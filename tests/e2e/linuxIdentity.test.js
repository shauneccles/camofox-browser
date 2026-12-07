import fs from 'fs';
import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';
import { X11_TYPE1_DIR, X11_TYPE1_FAMILIES } from '../../lib/linux-identity.js';

// The launched Linux identity's user agent and fonts agree, by Pixelscan's rule (lib/linux-identity.js): its
// font check draws each font it probes for a Linux Firefox into a canvas, keeps the first font per distinct
// image, and passes only when all of REQUIRED are kept. The probe list and draw string are Pixelscan's own
// (/s/api/gf and chunk-677JMT7A.js, 2026-11-28); REQUIRED is what /s/api/co accepted, one font left out at a time.
const PROBED = ['Abyssinica SIL', 'DejaVu Sans', 'Liberation Mono', 'Liberation Sans', 'Liberation Serif', 'Lohit Tamil', 'Padauk', 'Waree', 'DejaVu Serif', 'Lohit Kannada', 'Samyak Devanagari', 'OpenSymbol', 'Nakula', 'Chandas', 'Keraleeyam', 'Meera', 'Kalimati', 'KacstQurn', 'Gubbi', 'Tibetan Machine Uni', 'Umpush', 'DejaVu Sans Mono', 'Purisa', 'Pothana2000', 'Noto Serif CJK JP', 'Norasi', 'Loma', 'Karumbi', 'mry_KacstQurn', 'Noto Serif CJK SC', 'Likhan', 'Padauk Book', 'Phetsarath OT', 'Sawasdee', 'Sahadeva', 'Tlwg Typist', 'Noto Sans Mono CJK SC', 'Manjari', 'Ubuntu', 'Chilanka', 'FreeSerif', 'Lohit Assamese', 'AnjaliOldLipi', 'Samyak Gujarati', 'Kinnari', 'KacstOne', 'Kalapi', 'Laksaman', 'Liberation Sans Narrow', 'padmaa', 'Ani', 'Rachana', 'Pagul', 'Lohit Telugu', 'Samanata', 'Droid Sans Fallback', 'Vemana2000', 'Lohit Gujarati', 'KacstDecorative', 'Lohit Malayalam', 'Noto Sans CJK HK', 'FreeSans', 'Sarai', 'Lohit Devanagari', 'Noto Color Emoji', 'Uroob', 'Noto Mono', 'Dyuthi', 'Suruma', 'Jamrul', 'Saab', 'Navilu', 'Gargi', 'Garuda', 'Rekha', 'Lohit Gurmukhi', 'Khmer OS System', 'Bitstream Charter'];
const REQUIRED = ['Abyssinica SIL', 'DejaVu Sans', 'Liberation Mono', 'Liberation Sans', 'Liberation Serif', 'DejaVu Serif', 'OpenSymbol', 'DejaVu Sans Mono', 'Noto Serif CJK JP', 'Noto Serif CJK SC', 'Noto Sans Mono CJK SC', 'Ubuntu', 'Liberation Sans Narrow', 'Droid Sans Fallback', 'Noto Sans CJK HK', 'Noto Color Emoji', 'Noto Mono', 'Bitstream Charter'];
const LINUX_FIREFOX_DRAW = [0xE8, 0x152, 0x192, 0xE6, 0xBA, 0x2013, 0xE0, 0xAE, 0x2019, 0x3D, 0x33, 0x62B, 0x954, 0xB5D, 0xF71D, 0xE21, 0xE2, 0x2014, 0x152, 0xCC, 0x160, 0x26FD];

const hostHasX11Type1 = X11_TYPE1_FAMILIES.every(({ files }) => files.every((f) => fs.existsSync(X11_TYPE1_DIR + '/' + f)));
const describeLinux = process.platform === 'linux' && !process.env.CAMOFOX_OS && hostHasX11Type1 ? describe : describe.skip;

describeLinux('Linux identity: user agent and fonts agree', () => {
  let serverUrl;
  let testSiteUrl;
  beforeAll(() => {
    ({ serverUrl, testSiteUrl } = getSharedEnv());
  });

  test("the plain Linux user agent, in the page and on the wire, and every font Pixelscan's Linux check requires", async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(testSiteUrl + '/pageGlobal');
      const evaluate = (expression) => client.request('POST', '/tabs/' + tabId + '/evaluate', { userId: client.userId, expression }).then((r) => r.result);
      const ua = await evaluate('navigator.userAgent');
      expect(ua).toMatch(/^Mozilla\/5\.0 \(X11; Linux x86_64; rv:\d+\.0\) Gecko\/20100101 Firefox\/\d+\.0$/);
      expect(await evaluate("fetch('/echo-user-agent').then((r) => r.text())")).toBe(ua);
      const kept = await evaluate('(' + function draw(fonts, codePoints) {
        const text = String.fromCodePoint(...codePoints);
        const canvas = document.createElement('canvas');
        canvas.width = 80;
        canvas.height = 10;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = 'red';
        const byImage = {};
        for (const font of fonts) {
          ctx.font = 'normal 4px ' + font;
          ctx.clearRect(0, 0, 80, 10);
          ctx.fillText(text, 5, 5);
          byImage[canvas.toDataURL()] ||= font;
        }
        return Object.values(byImage);
      }.toString() + ')(' + JSON.stringify(PROBED) + ', ' + JSON.stringify(LINUX_FIREFOX_DRAW) + ')');
      expect(REQUIRED.filter((f) => !kept.includes(f))).toEqual([]);
    } finally {
      await client.cleanup();
    }
  });
});
