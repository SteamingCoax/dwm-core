'use strict';

/**
 * Device tests that need no hardware.
 *
 * A `Device` normally opens the serial port itself. `options.createConnection`
 * lets something else supply the connection, which is how an application shares
 * one meter between several clients, and how these tests drive the request
 * engine without a meter.
 */

const assert = require('assert');
const { EventEmitter } = require('events');
const { describe } = require('./harness');
const { Device, DwmError, NotConnectedError } = require('../src');

/** A connection that answers like a meter. */
class FakeConnection extends EventEmitter {
  constructor({ answers = ['1', '2'], chunk = 0, failOpen = false } = {}) {
    super();
    this.isOpen = false;
    this.written = [];
    this.answers = answers; // protocol versions this "meter" replies to
    this.chunk = chunk; // split replies into pieces of this many characters
    this.failOpen = failOpen;
    this.closeCalls = 0;
  }

  async open() {
    if (this.failOpen) throw new Error('port busy');
    this.isOpen = true;
  }

  async write(text) {
    this.written.push(text);
    const proto = (text.match(/proto=(\S+)/) || [])[1];
    const cmd = (text.match(/cmd=(\S+)/) || [])[1];
    const req = (text.match(/req=(\S+)/) || [])[1];
    if (!this.answers.includes(proto)) return;
    const reply = `proto=${proto} type=resp status=ok cmd=${cmd} req=${req} uid=205F33AE5442\r\n`;
    setImmediate(() => this.deliver(reply));
  }

  deliver(text) {
    if (!this.chunk) return void this.emit('data', text);
    for (let i = 0; i < text.length; i += this.chunk) this.emit('data', text.slice(i, i + this.chunk));
  }

  async close() {
    this.closeCalls += 1;
    this.isOpen = false;
  }
}

function makeDevice(connectionOptions, deviceOptions = {}) {
  const made = [];
  const device = new Device('/dev/fake', {
    pacingMs: 0,
    timeoutMs: 80,
    ...deviceOptions,
    createConnection: (path, options) => {
      const connection = new FakeConnection(connectionOptions);
      connection.createdWith = { path, options };
      made.push(connection);
      return connection;
    },
  });
  return { device, made };
}

describe('device: a supplied connection', ({ test }) => {
  test('open() uses the supplied connection and passes path and baud rate', async () => {
    const { device, made } = makeDevice({}, { baudRate: 57600 });
    await device.open();
    assert.strictEqual(made.length, 1);
    assert.deepStrictEqual(made[0].createdWith, { path: '/dev/fake', options: { baudRate: 57600 } });
    assert.strictEqual(device.isOpen, true);
    assert.strictEqual(device.connection, made[0]);
    await device.close();
  });

  test('the probe and a request run over it, matched by request id', async () => {
    const { device, made } = makeDevice();
    await device.open();
    const sent = made[0].written.length;
    assert.ok(sent >= 1, 'the probe wrote at least one frame');
    const response = await device.send('sys.id');
    assert.strictEqual(response.uid, '205F33AE5442');
    assert.strictEqual(made[0].written.length, sent + 1);
    await device.close();
  });

  test('a reply split across chunks is reassembled', async () => {
    const { device } = makeDevice({ chunk: 7 });
    await device.open();
    const response = await device.send('sys.id');
    assert.strictEqual(response.uid, '205F33AE5442');
    await device.close();
  });

  test('a meter that only answers proto=2 is still probed successfully', async () => {
    const { device } = makeDevice({ answers: ['2'] }, { timeoutMs: 40 });
    await device.open({ probeTimeoutMs: 40 });
    assert.strictEqual(String(device.protocolVersion), '2');
    await device.close();
  });

  test('a meter that answers nothing fails the probe and the connection is closed', async () => {
    const { device, made } = makeDevice({ answers: [] });
    await assert.rejects(() => device.open({ probeTimeoutMs: 30 }), /did not respond to the API probe/);
    assert.strictEqual(device.isOpen, false);
    assert.strictEqual(made[0].closeCalls, 1);
  });

  test('close() closes the supplied connection, and open() asks for a new one', async () => {
    const { device, made } = makeDevice();
    await device.open();
    await device.close();
    assert.strictEqual(made[0].closeCalls, 1);
    assert.strictEqual(device.isOpen, false);
    await assert.rejects(() => device.send('sys.id'), NotConnectedError);
    await device.open();
    assert.strictEqual(made.length, 2);
    assert.strictEqual(device.connection, made[1]);
    await device.send('sys.id');
    await device.close();
  });

  test('the connection closing underneath emits disconnect and rejects what is pending', async () => {
    const { device, made } = makeDevice();
    await device.open();
    let disconnected = 0;
    device.on('disconnect', () => { disconnected += 1; });
    made[0].answers = []; // the next request gets no reply
    const pending = device.send('sys.id', {}, { allowLegacyFallback: false, timeoutMs: 1000 });
    setImmediate(() => { made[0].isOpen = false; made[0].emit('close'); });
    await assert.rejects(() => pending, NotConnectedError);
    assert.strictEqual(disconnected, 1);
    assert.strictEqual(device.isOpen, false);
  });

  test('events from a connection that was replaced are ignored', async () => {
    const { device, made } = makeDevice();
    await device.open();
    await device.close();
    await device.open();
    let disconnected = 0;
    const errors = [];
    device.on('disconnect', () => { disconnected += 1; });
    device.on('error', (error) => errors.push(error));
    made[0].emit('close');
    made[0].emit('error', new Error('late'));
    made[0].emit('data', 'proto=2 type=resp status=ok cmd=sys.id req=999\r\n');
    assert.strictEqual(disconnected, 0);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(device.isOpen, true);
    await device.close();
  });

  test('closing while a write is in progress rejects the request and nothing else', async () => {
    const { device, made } = makeDevice();
    await device.open();
    let finishWrite;
    made[0].write = () => new Promise((resolve) => { finishWrite = resolve; });
    const stray = [];
    const onStray = (error) => stray.push(error);
    process.on('unhandledRejection', onStray);
    try {
      const request = device.send('sys.id');
      const outcome = assert.rejects(request, NotConnectedError);
      await new Promise((resolve) => setImmediate(resolve)); // the write has started
      await device.close();
      await new Promise((resolve) => setTimeout(resolve, 20)); // long enough for a stray rejection to be reported
      finishWrite();
      await outcome;
      assert.deepStrictEqual(stray, []);
    } finally {
      process.off('unhandledRejection', onStray);
    }
  });

  test('a failed open leaves the device closed and reports the cause', async () => {
    const { device } = makeDevice({ failOpen: true });
    await assert.rejects(() => device.open(), /port busy/);
    assert.strictEqual(device.isOpen, false);
    assert.strictEqual(device.connection, null);
  });

  test('refuses a createConnection that is not a function or returns the wrong thing', async () => {
    assert.throws(() => new Device('/dev/fake', { createConnection: {} }), DwmError);
    const device = new Device('/dev/fake', { createConnection: () => ({}) });
    await assert.rejects(() => device.open(), /must return an object with on, open, write and close/);
    assert.strictEqual(device.isOpen, false);
  });
});
