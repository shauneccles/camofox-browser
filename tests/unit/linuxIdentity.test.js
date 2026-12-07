import fs from 'fs';
import os from 'os';
import path from 'path';
import { alignLinuxIdentity, X11_TYPE1_FAMILIES } from '../../lib/linux-identity.js';

// Camoufox hands the browser its identity as CAMOU_CONFIG_1..N, each at most 32767 code points on Linux.
function launchOptionsWith(config, extraEnv = {}) {
  const json = JSON.stringify(config);
  const cps = Array.from(json);
  const env = { ...extraEnv };
  for (let i = 0; i * 32767 < cps.length; i++) env['CAMOU_CONFIG_' + (i + 1)] = cps.slice(i * 32767, (i + 1) * 32767).join('');
  return { env, args: [] };
}
function configOf(options) {
  const keys = Object.keys(options.env).filter((k) => /^CAMOU_CONFIG_\d+$/.test(k)).sort((a, b) => Number(a.split('_').pop()) - Number(b.split('_').pop()));
  keys.forEach((k, i) => expect(k).toBe('CAMOU_CONFIG_' + (i + 1)));
  for (const k of keys) expect(Array.from(options.env[k]).length).toBeLessThanOrEqual(32767);
  return JSON.parse(keys.map((k) => options.env[k]).join(''));
}

const UBUNTU_UA = 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:158.0) Gecko/20100101 Firefox/158.0';
const PLAIN_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:158.0) Gecko/20100101 Firefox/158.0';

describe('alignLinuxIdentity', () => {
  let dir;
  let fontDir;
  let fontconfig;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-identity-'));
    fontDir = path.join(dir, 'Type1');
    fs.mkdirSync(fontDir);
    for (const { files } of X11_TYPE1_FAMILIES) for (const f of files) fs.writeFileSync(path.join(fontDir, f), 'font');
    fontconfig = path.join(dir, 'fonts-abc.conf');
    fs.writeFileSync(fontconfig, '<fontconfig><dir>/bundle/fonts/L</dir></fontconfig>\n');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const linuxConfig = (ua, extra = {}) => ({ 'navigator.userAgent': ua, 'navigator.platform': 'Linux x86_64', 'navigator.oscpu': 'Linux x86_64', 'navigator.appVersion': '5.0 (X11)', fonts: ['DejaVu Sans', 'Ubuntu', 'Liberation Sans'], 'webGl:renderer': 'x', ...extra });

  test('an Ubuntu user agent becomes the plain Linux one, and nothing else in the identity changes', () => {
    const options = launchOptionsWith(linuxConfig(UBUNTU_UA), { FONTCONFIG_FILE: fontconfig });
    const before = configOf(options);
    const result = alignLinuxIdentity(options, { fontDir });
    const after = configOf(options);
    expect(after['navigator.userAgent']).toBe(PLAIN_UA);
    expect(result.userAgent).toEqual({ from: UBUNTU_UA, to: PLAIN_UA });
    for (const k of Object.keys(before)) if (k !== 'navigator.userAgent' && k !== 'fonts') expect(after[k]).toEqual(before[k]);
    expect(after.fonts.slice(0, 3)).toEqual(before.fonts);
  });

  test("the X11 Type 1 families are added to the font list, and the browser's fontconfig reaches their directory", () => {
    const options = launchOptionsWith(linuxConfig(PLAIN_UA), { FONTCONFIG_FILE: fontconfig });
    const result = alignLinuxIdentity(options, { fontDir });
    const cfg = configOf(options);
    expect(result.userAgent).toBeNull();
    expect(cfg['navigator.userAgent']).toBe(PLAIN_UA);
    expect(result.fontsAdded).toEqual(['Bitstream Charter', 'Courier 10 Pitch']);
    expect(cfg.fonts).toEqual(['DejaVu Sans', 'Ubuntu', 'Liberation Sans', 'Bitstream Charter', 'Courier 10 Pitch']);
    const wrapper = options.env.FONTCONFIG_FILE;
    expect(wrapper).not.toBe(fontconfig);
    const xml = fs.readFileSync(wrapper, 'utf8');
    expect(xml).toContain('<include ignore_missing="no">' + fontconfig + '</include>');
    expect(xml).toContain('<dir>' + fontDir + '</dir>');
    // A second launch from the same Camoufox fontconfig reuses the file rather than writing another.
    const again = launchOptionsWith(linuxConfig(PLAIN_UA), { FONTCONFIG_FILE: fontconfig });
    alignLinuxIdentity(again, { fontDir });
    expect(again.env.FONTCONFIG_FILE).toBe(wrapper);
  });

  test('a family already in the list is not added twice', () => {
    const options = launchOptionsWith(linuxConfig(PLAIN_UA, { fonts: ['Bitstream Charter', 'Ubuntu'] }), { FONTCONFIG_FILE: fontconfig });
    alignLinuxIdentity(options, { fontDir });
    expect(configOf(options).fonts).toEqual(['Bitstream Charter', 'Ubuntu', 'Courier 10 Pitch']);
  });

  test('a family whose files the host lacks is not claimed, and the fontconfig is left alone', () => {
    fs.rmSync(path.join(fontDir, X11_TYPE1_FAMILIES[0].files[0]));
    fs.rmSync(path.join(fontDir, X11_TYPE1_FAMILIES[1].files[0]));
    const options = launchOptionsWith(linuxConfig(UBUNTU_UA), { FONTCONFIG_FILE: fontconfig });
    const result = alignLinuxIdentity(options, { fontDir });
    expect(result.fontsAdded).toEqual([]);
    expect(result.fontsMissing).toEqual(['Bitstream Charter', 'Courier 10 Pitch']);
    expect(options.env.FONTCONFIG_FILE).toBe(fontconfig);
    const cfg = configOf(options);
    expect(cfg.fonts).toEqual(['DejaVu Sans', 'Ubuntu', 'Liberation Sans']);
    expect(cfg['navigator.userAgent']).toBe(PLAIN_UA);
  });

  test('a config past one chunk is split again into chunks the browser can read', () => {
    const big = Array.from({ length: 4000 }, (_, i) => 'Font family number ' + i + ' \u{1F600}');
    const options = launchOptionsWith(linuxConfig(UBUNTU_UA, { fonts: big }), { FONTCONFIG_FILE: fontconfig });
    expect(Object.keys(options.env).filter((k) => k.startsWith('CAMOU_CONFIG_')).length).toBeGreaterThan(2);
    alignLinuxIdentity(options, { fontDir });
    const cfg = configOf(options);
    expect(cfg.fonts.slice(0, big.length)).toEqual(big);
    expect(cfg['navigator.userAgent']).toBe(PLAIN_UA);
  });

  test('a Windows or macOS identity is not touched', () => {
    for (const ua of ['Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:158.0) Gecko/20100101 Firefox/158.0', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:158.0) Gecko/20100101 Firefox/158.0']) {
      const options = launchOptionsWith({ 'navigator.userAgent': ua, fonts: ['Arial'] }, { FONTCONFIG_FILE: fontconfig });
      const env = { ...options.env };
      const result = alignLinuxIdentity(options, { fontDir });
      expect(result).toEqual({ linux: false, userAgent: null, fontsAdded: [], fontsMissing: [], fontconfig: null });
      expect(options.env).toEqual(env);
    }
  });

  test('options without a Camoufox config are left as they are', () => {
    const options = { env: { PATH: '/bin' } };
    expect(alignLinuxIdentity(options, { fontDir }).linux).toBe(false);
    expect(options.env).toEqual({ PATH: '/bin' });
  });
});
