// The environment Xvfb is started with. camoufox's VirtualDisplay hands Xvfb the server's whole environment
// (CAMOFOX_ACCESS_KEY among it); Xvfb needs none of it. It gets PATH and HOME, and the Mesa software-GLX settings
// camoufox's own serverEnv() adds. camoufox already ties Xvfb to the server's life (setpriv --pdeathsig TERM).
export function xvfbServerEnv(env = process.env) {
  return {
    PATH: env.PATH,
    HOME: env.HOME,
    __GLX_VENDOR_LIBRARY_NAME: 'mesa',
    LIBGL_ALWAYS_SOFTWARE: '1',
  };
}
