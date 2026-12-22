// Adapt the pinned libcurl-transport 1.5.2 bundle without removing its license.
const socketOptions = "headers: requestHeaders\n    });";
const sessionInit =
	"    this.session = new libcurl.HTTPSession({\n      proxy: this.proxy\n    });";

export function replaceOnce(source, before, after) {
	if (source.split(before).length !== 2)
		throw new Error("Upstream compatibility changed; review the adapter.");
	return source.replace(before, after);
}

export function adaptCurlTransport(source) {
	// CurlSession's constructor calls check_loaded(true). The upstream init()
	// constructs a session before waiting for WASM, so a cold worker can fail
	// immediately even when Wisp and the selected proxy are healthy.
	source = replaceOnce(
		source,
		sessionInit,
		`    if (!libcurl.ready) {
      await new Promise((resolve, reject) => {
        const cleanup = () => {
          libcurl.events.removeEventListener("libcurl_load", loaded);
          libcurl.events.removeEventListener("libcurl_abort", aborted);
        };
        const loaded = () => { cleanup(); resolve(); };
        const aborted = () => { cleanup(); reject(new Error("libcurl runtime initialization failed.")); };
        libcurl.events.addEventListener("libcurl_load", loaded, { once: true });
        libcurl.events.addEventListener("libcurl_abort", aborted, { once: true });
        if (libcurl.ready) loaded();
      });
    }
${sessionInit}`
	);
	// The pinned version forwards a proxy for HTTPS but not WebSockets.
	return replaceOnce(
		source,
		socketOptions,
		"headers: requestHeaders, proxy: this.proxy\n    });"
	);
}
