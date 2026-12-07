"""The GL renderer Mesa gives this display, and whether Mesa calls it hardware: glxinfo -B's two lines, without mesa-utils.

Prints one JSON object: {"renderer", "vendor", "version", "accelerated", "direct"} or {"error"}. Reads DISPLAY and the
environment (GALLIUM_DRIVER) like any GL client; draws nothing.
"""
import ctypes
import json
import sys

GLX_DRAWABLE_TYPE, GLX_PBUFFER_BIT, GLX_RENDER_TYPE, GLX_RGBA_BIT = 0x8010, 0x4, 0x8011, 0x1
GLX_PBUFFER_WIDTH, GLX_PBUFFER_HEIGHT, GLX_RGBA_TYPE = 0x8041, 0x8040, 0x8014
GLX_RENDERER_ACCELERATED_MESA = 0x8186
GL_VENDOR, GL_RENDERER, GL_VERSION = 0x1F00, 0x1F01, 0x1F02


def probe():
    x11 = ctypes.CDLL("libX11.so.6")
    gl = ctypes.CDLL("libGL.so.1")
    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x11.XDefaultScreen.argtypes = [ctypes.c_void_p]
    x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
    gl.glXChooseFBConfig.restype = ctypes.POINTER(ctypes.c_void_p)
    gl.glXChooseFBConfig.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
    gl.glXCreatePbuffer.restype = ctypes.c_ulong
    gl.glXCreatePbuffer.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_int)]
    gl.glXCreateNewContext.restype = ctypes.c_void_p
    gl.glXCreateNewContext.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
    gl.glXMakeContextCurrent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_void_p]
    gl.glXIsDirect.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    gl.glXGetProcAddressARB.restype = ctypes.c_void_p
    gl.glXGetProcAddressARB.argtypes = [ctypes.c_char_p]
    gl.glGetString.restype = ctypes.c_char_p
    gl.glGetString.argtypes = [ctypes.c_uint]
    dpy = x11.XOpenDisplay(None)
    if not dpy:
        return {"error": "cannot open the display"}
    try:
        screen = x11.XDefaultScreen(dpy)
        attrs = (ctypes.c_int * 5)(GLX_DRAWABLE_TYPE, GLX_PBUFFER_BIT, GLX_RENDER_TYPE, GLX_RGBA_BIT, 0)
        n = ctypes.c_int(0)
        configs = gl.glXChooseFBConfig(dpy, screen, attrs, ctypes.byref(n))
        if not configs or n.value < 1:
            return {"error": "no GLX pbuffer config"}
        size = (ctypes.c_int * 5)(GLX_PBUFFER_WIDTH, 1, GLX_PBUFFER_HEIGHT, 1, 0)
        pbuffer = gl.glXCreatePbuffer(dpy, configs[0], size)
        ctx = gl.glXCreateNewContext(dpy, configs[0], GLX_RGBA_TYPE, None, 1)
        if not ctx or not gl.glXMakeContextCurrent(dpy, pbuffer, pbuffer, ctx):
            return {"error": "no GLX context"}
        out = {k: (gl.glGetString(v) or b"").decode("utf-8", "replace") for k, v in
               (("vendor", GL_VENDOR), ("renderer", GL_RENDERER), ("version", GL_VERSION))}
        out["direct"] = bool(gl.glXIsDirect(dpy, ctx))
        query = gl.glXGetProcAddressARB(b"glXQueryCurrentRendererIntegerMESA")
        out["accelerated"] = None
        if query:
            fn = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_uint))(query)
            value = ctypes.c_uint(0)
            if fn(GLX_RENDERER_ACCELERATED_MESA, ctypes.byref(value)):
                out["accelerated"] = bool(value.value)
        return out
    finally:
        x11.XCloseDisplay(dpy)


if __name__ == "__main__":
    try:
        result = probe()
    except OSError as e:
        result = {"error": str(e)}
    print(json.dumps(result))
    sys.exit(0 if "error" not in result else 1)
