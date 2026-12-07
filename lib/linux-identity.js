// Make a Linux identity's user agent and fonts agree the way a real X11 Linux desktop's do.
//
// Measured 2026-11-28 through Pixelscan (patch 0038's commit message has the numbers). Its font check asks
// /s/api/gf for the fonts to probe (79 for a Linux user agent), finds the present ones by drawing each into a
// canvas and keeping the first font per distinct image, and /s/api/co passes the set only when 18 of them are
// there: what Camoufox's Linux fonts give, plus Bitstream Charter. Camoufox's Linux font model lacks that family,
// which every Debian and Ubuntu machine with an X server has from xfonts-scalable (Type 1, beside Courier 10 Pitch).
// The draw string Pixelscan uses for an Ubuntu Firefox user agent renders Noto Serif CJK SC exactly like
// Noto Serif CJK JP, so SC is never found and that identity fails the check whatever its fonts. The plain
// "X11; Linux x86_64" user agent, the one Mozilla's own builds send (on Ubuntu too), passes with Charter present.
//
// So, for a Linux identity only, after Camoufox has built it:
//   - an "X11; Ubuntu; Linux" user agent loses the Ubuntu token (fpgen draws it for about 1 launch in 7);
//   - each X11 Type 1 family whose files the host has is added to the font list, and the browser's fontconfig
//     (Camoufox's own, which lists only its bundled fonts) is wrapped to reach that directory too.
// Everything else Camoufox drew (fonts, GPU, screen, cores, voices) stays as drawn.

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export const X11_TYPE1_DIR = '/usr/share/fonts/X11/Type1';
// xfonts-scalable's Bitstream fonts, by file (regular, italic, bold, bold italic).
export const X11_TYPE1_FAMILIES = [
  { family: 'Bitstream Charter', files: ['c0648bt_.pfb', 'c0649bt_.pfb', 'c0632bt_.pfb', 'c0633bt_.pfb'] },
  { family: 'Courier 10 Pitch', files: ['c0419bt_.pfb', 'c0582bt_.pfb', 'c0583bt_.pfb', 'c0611bt_.pfb'] },
];

// Camoufox splits the config JSON into CAMOU_CONFIG_1..N of at most this many code points on Linux.
const CHUNK_CODE_POINTS = 32767;
const CONFIG_KEY = /^CAMOU_CONFIG_(\d+)$/;
const UBUNTU_UA = /\(X11; Ubuntu; Linux /;

function readConfig(env) {
  const keys = Object.keys(env || {}).filter((k) => CONFIG_KEY.test(k)).sort((a, b) => Number(CONFIG_KEY.exec(a)[1]) - Number(CONFIG_KEY.exec(b)[1]));
  if (!keys.length) return null;
  try {
    return { keys, config: JSON.parse(keys.map((k) => env[k]).join('')) };
  } catch {
    return null;
  }
}

function writeConfig(env, keys, config) {
  for (const k of keys) delete env[k];
  const cps = Array.from(JSON.stringify(config));
  for (let i = 0; i * CHUNK_CODE_POINTS < cps.length; i++) {
    env['CAMOU_CONFIG_' + (i + 1)] = cps.slice(i * CHUNK_CODE_POINTS, (i + 1) * CHUNK_CODE_POINTS).join('');
  }
}

const xmlText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// A fontconfig that is Camoufox's plus the extra directory, beside Camoufox's and named for its content.
function wrapFontconfig(original, fontDir) {
  const xml = '<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n<fontconfig>\n'
    + '\t<include ignore_missing="no">' + xmlText(original) + '</include>\n'
    + '\t<dir>' + xmlText(fontDir) + '</dir>\n</fontconfig>\n';
  const hash = crypto.createHash('sha256').update(xml).digest('hex').slice(0, 12);
  const file = path.join(path.dirname(original), 'fonts-x11-' + hash + '.conf');
  let current = null;
  try { current = fs.readFileSync(file, 'utf8'); } catch { /* not written yet */ }
  if (current !== xml) {
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, xml);
    fs.renameSync(tmp, file);
  }
  return file;
}

/**
 * Align a launch's Linux identity in place (see the header). `options` is what camoufox's launchOptions() built.
 * @returns {{linux: boolean, userAgent: {from: string, to: string}|null, fontsAdded: string[], fontsMissing: string[], fontconfig: string|null}}
 */
export function alignLinuxIdentity(options, { fontDir = X11_TYPE1_DIR, families = X11_TYPE1_FAMILIES } = {}) {
  const result = { linux: false, userAgent: null, fontsAdded: [], fontsMissing: [], fontconfig: null };
  const env = options?.env;
  const read = readConfig(env);
  const ua = read?.config?.['navigator.userAgent'];
  if (typeof ua !== 'string' || !/\(X11; (?:[^;)]+; )?Linux /.test(ua)) return result;
  result.linux = true;
  const { keys, config } = read;

  if (UBUNTU_UA.test(ua)) {
    const plain = ua.replace(UBUNTU_UA, '(X11; Linux ');
    config['navigator.userAgent'] = plain;
    result.userAgent = { from: ua, to: plain };
  }

  const fonts = Array.isArray(config.fonts) ? config.fonts : null;
  for (const { family, files } of families) {
    if (!files.every((f) => fs.existsSync(path.join(fontDir, f)))) {
      result.fontsMissing.push(family);
      continue;
    }
    if (fonts && !fonts.includes(family)) {
      fonts.push(family);
      result.fontsAdded.push(family);
    }
  }
  if (result.fontsAdded.length && env.FONTCONFIG_FILE) {
    env.FONTCONFIG_FILE = wrapFontconfig(env.FONTCONFIG_FILE, fontDir);
    result.fontconfig = env.FONTCONFIG_FILE;
  }

  if (result.userAgent || result.fontsAdded.length) writeConfig(env, keys, config);
  return result;
}
