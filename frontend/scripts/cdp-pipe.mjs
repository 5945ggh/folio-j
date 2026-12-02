// Shared transport for the offline browser regressions and loading measurements.
export function connectCdpPipe(browser, onEvent = () => {}) {
	let serial = 0;
	let incoming = "";
	let stderr = "";
	let lastMethod = "launch";
	let stoppedError;
	const pending = new Map();
	const closed = new Promise((resolve) => browser.once("close", resolve));
	const abort = (error) => {
		stoppedError ??= error;
		for (const waiter of pending.values()) waiter.reject(stoppedError);
		pending.clear();
	};
	const command = (method, params = {}, sessionId) =>
		new Promise((resolve, reject) => {
			if (stoppedError) return reject(stoppedError);
			lastMethod = method;
			const id = ++serial;
			pending.set(id, { resolve, reject });
			browser.stdio[3].write(
				`${JSON.stringify({ id, method, params, sessionId })}\0`,
				(error) => {
					if (error) abort(error);
				},
			);
		});
	browser.stderr?.setEncoding("utf8");
	browser.stderr?.on("data", (chunk) => {
		stderr = (stderr + chunk).slice(-4000);
	});
	browser.stdio[4].setEncoding("utf8");
	browser.stdio[4].on("data", (chunk) => {
		incoming += chunk;
		let boundary = incoming.indexOf("\0");
		while (boundary !== -1) {
			try {
				const message = JSON.parse(incoming.slice(0, boundary));
				incoming = incoming.slice(boundary + 1);
				const waiter = pending.get(message.id);
				if (waiter) {
					pending.delete(message.id);
					if (message.error)
						waiter.reject(new Error(JSON.stringify(message.error)));
					else waiter.resolve(message.result);
				} else if (message.method) {
					// Event handlers can send commands; never block the response reader.
					Promise.resolve(onEvent(message)).catch(abort);
				}
			} catch (error) {
				abort(error);
				return;
			}
			boundary = incoming.indexOf("\0");
		}
	});
	browser.on("error", abort);
	browser.stdio[3].on("error", abort);
	browser.stdio[4].on("error", abort);
	browser.on("exit", (code, signal) =>
		abort(new Error(`Chrome exited (${code ?? signal}): ${stderr}`)),
	);
	return {
		command,
		abort,
		get lastMethod() {
			return lastMethod;
		},
		get stderr() {
			return stderr;
		},
		async close() {
			abort(new Error("CDP connection closed"));
			if (browser.exitCode === null && browser.signalCode === null)
				browser.kill();
			await closed;
		},
	};
}
