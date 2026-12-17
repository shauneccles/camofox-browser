import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { xvfbDisplayArgs } from '../../lib/xvfb-env.js';

// A /tmp and a /proc/net/unix of the test's own.
function scratch({ locks = [], sockets = [], listening = [] } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xvfb-display-'));
  fs.mkdirSync(path.join(tmpDir, '.X11-unix'));
  for (const n of locks) fs.writeFileSync(path.join(tmpDir, `.X${n}-lock`), '1234\n');
  for (const n of sockets) fs.writeFileSync(path.join(tmpDir, '.X11-unix', `X${n}`), '');
  const header = 'Num       RefCount Protocol Flags    Type St Inode Path\n';
  const lines = listening.map((name, i) => `0000000000000000: 00000002 00000000 00010000 0001 01 ${8000 + i} ${name}\n`);
  const netUnix = path.join(tmpDir, 'net-unix');
  fs.writeFileSync(netUnix, header + lines.join(''));
  return { tmpDir, netUnix };
}

describe('xvfbDisplayArgs', () => {
  test('without CAMOFOX_XVFB_MIN_DISPLAY, Xvfb chooses as before', () => {
    expect(xvfbDisplayArgs({}, scratch())).toEqual([]);
    expect(xvfbDisplayArgs({ CAMOFOX_XVFB_MIN_DISPLAY: ' ' }, scratch())).toEqual([]);
  });

  test('gives the minimum when nothing holds it', () => {
    expect(xvfbDisplayArgs({ CAMOFOX_XVFB_MIN_DISPLAY: '99' }, scratch())).toEqual([':99']);
  });

  test('passes over a number with a lock file, a socket file, or a listening socket, abstract or not', () => {
    const where = scratch({
      locks: [99],
      sockets: [100],
      listening: ['@/tmp/.X11-unix/X101', '/tmp/.X11-unix/X102', '@/tmp/.X11-unix/X0'],
    });
    expect(xvfbDisplayArgs({ CAMOFOX_XVFB_MIN_DISPLAY: '99' }, where)).toEqual([':103']);
  });

  test('a socket for another number is no obstacle', () => {
    const where = scratch({ listening: ['@/tmp/.X11-unix/X990', '/tmp/.X11-unix/X9'] });
    expect(xvfbDisplayArgs({ CAMOFOX_XVFB_MIN_DISPLAY: '99' }, where)).toEqual([':99']);
  });

  test('without /proc/net/unix the files still count', () => {
    const where = scratch({ locks: [99] });
    expect(xvfbDisplayArgs({ CAMOFOX_XVFB_MIN_DISPLAY: '99' }, { ...where, netUnix: '/nonexistent/net-unix' })).toEqual([':100']);
  });

  test('refuses a value that is not a display number', () => {
    for (const bad of [':99', '-1', '9x', '1e2', '123456']) {
      expect(() => xvfbDisplayArgs({ CAMOFOX_XVFB_MIN_DISPLAY: bad }, scratch())).toThrow(/CAMOFOX_XVFB_MIN_DISPLAY/);
    }
  });

  test('gives up after 100 numbers rather than search for ever', () => {
    const where = scratch({ locks: Array.from({ length: 100 }, (_, i) => 99 + i) });
    expect(() => xvfbDisplayArgs({ CAMOFOX_XVFB_MIN_DISPLAY: '99' }, where)).toThrow(/no free X display from :99 to :198/);
  });
});
