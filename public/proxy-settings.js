import { importProxy, manualProxy } from "./proxy-config.js";
export function initProxySettings(connection) {
	const $ = (id) => document.getElementById(id);
	const control = new SharedWorker("/proxy-worker.js?v=4", "bare-mux-worker");
	let resolveReady;
	const ready = new Promise((resolve) => {
		resolveReady = resolve;
	});
	let generation = null,
		mode = "default",
		connectionState = "connecting",
		busy = false;
	let engine;
	let testWorker;
	const stopTest = () => {
		testWorker?.port.postMessage({ shutdown: true });
		testWorker?.port.close();
		testWorker = null;
	};
	const status = (text) => ($("proxy-status").textContent = text);
	const clear = () => {
		for (const id of [
			"proxy-url",
			"proxy-host",
			"proxy-port",
			"proxy-user",
			"proxy-password",
		])
			$(id).value = "";
	};
	const fields = {
		protocol: "proxy-protocol",
		host: "proxy-host",
		port: "proxy-port",
		username: "proxy-user",
		password: "proxy-password",
	};
	const configuredProxy = () =>
		manualProxy(
			Object.fromEntries(
				Object.entries(fields).map(([key, id]) => [key, $(id).value])
			)
		);
	const importDetails = () => {
		if (!$("proxy-url").value.trim()) return;
		try {
			const details = importProxy(
				$("proxy-url").value,
				$("proxy-protocol").value
			);
			for (const [key, id] of Object.entries(fields))
				$(id).value = details[key];
			status("Proxy details imported");
		} catch (error) {
			status(error.message);
		}
	};
	$("proxy-url").addEventListener("input", importDetails);
	$("proxy-url").addEventListener("paste", () => setTimeout(importDetails, 0));
	const heartbeat = () => control.port.postMessage({ control: "heartbeat" });
	control.onerror = () => {
		connectionState = "failed";
		$("proxy-mode").textContent = "Unavailable";
		status(
			"Could not load the connection worker. Close any older Gurt's Browser tabs, then reload."
		);
		resolveReady();
	};
	control.port.onmessage = ({ data }) => {
		if (data.spawn) {
			engine?.port.close();
			engine = new SharedWorker("/proxy-transport-worker.js?v=4", {
				name: data.engineName,
				type: "module",
			});
			engine.onerror = () =>
				control.port.postMessage({
					control: "engine-error",
					generation: data.spawn,
				});
			if (data.attach)
				control.port.postMessage(
					{ engine: engine.port, generation: data.spawn },
					[engine.port]
				);
			return;
		}
		mode = data.mode;
		connectionState = data.connectionState;
		$("proxy-mode").textContent =
			(mode === "chess" ? "Chess" : mode === "custom" ? "Custom" : "Default") +
			(data.connectionState === "ready"
				? " — connected"
				: data.connectionState === "failed"
					? " — failed"
					: " — connecting");
		if (generation !== data.generation) {
			document.getElementById("sj-frame")?.remove();
			$("proxy-choice").value = mode === "chess" ? "default" : mode;
			$("proxy-fields").disabled = mode !== "custom";
			clear();
		}
		status(
			data.connectionState === "ready"
				? data.exitIP
					? "Connected. Verified exit IP: " + data.exitIP
					: mode === "chess"
						? "Shared Chess proxy ready."
						: "Default transport ready. Test Connection to check its exit IP."
				: data.connectionState === "failed"
					? data.connectionError
					: "Initializing transport and verifying exit IP…"
		);
		generation = data.generation;
		resolveReady();
	};
	control.port.start();
	control.port.postMessage({ control: "join" });
	const timer = setInterval(heartbeat, 15000);
	window.addEventListener("pagehide", () => {
		clear();
		clearInterval(timer);
		stopTest();
		control.port.postMessage({ control: "leave" });
		control.port.close();
		engine?.port.close();
	});
	window.addEventListener("pageshow", (event) => {
		if (event.persisted) location.reload();
	});
	document.addEventListener("visibilitychange", () => {
		if (!document.hidden) control.port.postMessage({ control: "join" });
	});
	$("proxy-choice").onchange = () => {
		$("proxy-fields").disabled = $("proxy-choice").value !== "custom";
		clear();
	};
	const setBusy = (value) => {
		busy = value;
		for (const button of $("proxy-form").querySelectorAll("button"))
			button.disabled =
				value && !["proxy-reset", "proxy-disconnect"].includes(button.id);
	};
	async function apply(proxy) {
		setBusy(true);
		try {
			await connection.setTransport("/libcurl/index.mjs", [
				{
					websocket:
						(location.protocol === "https:" ? "wss://" : "ws://") +
						location.host +
						"/wisp/",
					...(proxy ? { proxy } : {}),
				},
			]);
			clear();
		} catch {
			if (connectionState !== "failed")
				status(
					"Connection was not activated. Retry after checking the proxy settings."
				);
		} finally {
			setBusy(false);
		}
	}
	$("proxy-form").onsubmit = (event) => {
		event.preventDefault();
		if (busy) return;
		try {
			const proxy =
				$("proxy-choice").value === "default" ? null : configuredProxy();
			void apply(proxy);
		} catch (error) {
			status(error.message);
		}
	};
	const reset = () => {
		stopTest();
		clear();
		$("proxy-choice").value = "default";
		$("proxy-fields").disabled = true;
		void apply(null);
	};
	$("proxy-disconnect").onclick = reset;
	$("proxy-reset").onclick = reset;
	$("proxy-test").onclick = async () => {
		if (busy) return;
		setBusy(true);
		status("Testing entered settings…");
		const testedGeneration = generation;
		let timeout;
		let reply;
		let stage = "settings";
		try {
			const custom = $("proxy-choice").value === "custom";
			const proxy = custom ? configuredProxy() : null;
			stage = "connection";
			testWorker = new SharedWorker("/proxy-transport-worker.js?v=4", {
				name: "gurt-test-" + crypto.randomUUID(),
				type: "module",
			});
			testWorker.port.postMessage({
				configure: {
					verify: true,
					websocket:
						(location.protocol === "https:" ? "wss://" : "ws://") +
						location.host +
						"/wisp/",
					...(proxy ? { proxy } : {}),
				},
			});
			// Use the isolated worker directly: BareMux's ping retry can reconnect to the profile worker.
			const channel = new MessageChannel();
			reply = channel.port1;
			const result = new Promise((resolve, reject) => {
				reply.onmessage = ({ data }) =>
					data.type === "error" ? reject(data.error) : resolve(data.fetch);
				testWorker.port.onmessage = ({ data }) => {
					if (data.state === "failed") reject(new Error(data.message));
				};
				testWorker.onerror = () =>
					reject(new Error("Worker initialization failed"));
			});
			testWorker.port.postMessage(
				{
					message: {
						type: "fetch",
						fetch: {
							remote: "https://api.ipify.org?format=json",
							method: "GET",
							headers: {},
							body: undefined,
						},
					},
					port: channel.port2,
				},
				[channel.port2]
			);
			const body = await Promise.race([
				result.then(async (response) => {
					if (!response || response.status !== 200)
						throw new Error("IP check failed");
					return new Response(response.body).json();
				}),
				new Promise((_, reject) => {
					timeout = setTimeout(
						() => reject(new Error("Test timed out")),
						30000
					);
				}),
			]);
			if (generation !== testedGeneration) return;
			if (typeof body.ip !== "string" || !/^[0-9a-fA-F:.]+$/.test(body.ip))
				throw new Error();
			status(
				(custom ? "Entered proxy" : "Default") +
					" exit IP: " +
					body.ip +
					". Test succeeded. Click Connect to activate these settings."
			);
		} catch (error) {
			if (generation !== testedGeneration) return;
			const safeMessages = [
				"Transport initialization failed.",
				"Proxy verification request failed.",
				"Proxy authentication failed.",
				"Proxy hostname could not be resolved.",
				"Destination hostname could not be resolved.",
				"Proxy or destination is unreachable.",
				"Connection timed out.",
				"TLS connection failed.",
				"TLS certificate validation failed.",
				"SOCKS negotiation failed. Check credentials and provider access rules.",
				"Worker initialization failed",
				"Test timed out",
				"IP check failed",
			];
			const detail = safeMessages.includes(error?.message)
				? error.message
				: "Connection failed during request or response processing.";
			const code = /(?:Transport code|error code) (\d{1,3})\b/.exec(
				String(error?.message || "")
			)?.[1];
			status(
				stage === "settings"
					? "Enter valid proxy fields before testing. Check host and port (1–65535)."
					: detail +
							" No fallback to Default was used." +
							(code ? " Transport code " + code + "." : "")
			);
		} finally {
			clearTimeout(timeout);
			reply?.close();
			stopTest();
			setBusy(false);
		}
	};
	async function selectManagedChess(chessKey) {
		await ready;
		if (typeof chessKey !== "string" || !/^cg_[a-f0-9]{64}$/.test(chessKey))
			return false;
		let timer;
		try {
			await Promise.race([
				connection.setTransport("/chess-transport.js", [
					{
						managedChess: true,
						chessKey,
						websocket:
							(location.protocol === "https:" ? "wss://" : "ws://") +
							location.host +
							"/wisp/",
					},
				]),
				new Promise((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("Chess connection timed out.")),
						32000
					);
				}),
			]);
			// Selection and status are delivered over distinct MessagePorts.
			for (let i = 0; i < 40; i++) {
				if (mode === "chess" && connectionState === "ready") return true;
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			return false;
		} catch {
			return false;
		} finally {
			clearTimeout(timer);
		}
	}
	return {
		ready,
		control,
		selectManagedChess,
		reconnectDefault: () => ready.then(() => apply(null)),
		getState: () => ({ mode, connectionState, generation }),
	};
}
