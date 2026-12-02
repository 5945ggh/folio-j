import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { connectCdpPipe } from "./cdp-pipe.mjs";

function browserFixture(onEvent) {
	const browser = new EventEmitter();
	browser.stdio = [null, null, null, new PassThrough(), new PassThrough()];
	browser.stderr = new PassThrough();
	browser.exitCode = null;
	browser.signalCode = null;
	browser.kill = () => {
		browser.signalCode = "SIGTERM";
		browser.emit("exit", null, "SIGTERM");
		browser.emit("close");
	};
	return { browser, cdp: connectCdpPipe(browser, onEvent) };
}

test("pipe correlates out-of-order replies and decodes fragmented UTF-8 events", async () => {
	const events = [];
	const { browser, cdp } = browserFixture((event) => events.push(event));
	const first = cdp.command("first", { value: 1 }, "session");
	const second = cdp.command("second");
	const requests = browser.stdio[3]
		.read()
		.toString()
		.split("\0")
		.filter(Boolean);
	assert.deepEqual(requests.map(JSON.parse), [
		{ id: 1, method: "first", params: { value: 1 }, sessionId: "session" },
		{ id: 2, method: "second", params: {} },
	]);
	const messages = Buffer.from(
		'{"id":2,"result":{"value":2}}\0{"method":"event","params":{"text":"日語"}}\0{"id":1,"error":{"message":"failed"}}\0',
	);
	const rejected = assert.rejects(first, /failed/);
	for (const byte of messages) browser.stdio[4].write(Buffer.from([byte]));
	assert.deepEqual(await second, { value: 2 });
	await rejected;
	assert.deepEqual(events, [{ method: "event", params: { text: "日語" } }]);
	await cdp.close();
});

test("process failure rejects pending and future commands and preserves diagnostics", async () => {
	const { browser, cdp } = browserFixture();
	const pending = cdp.command("Target.createTarget");
	const rejected = assert.rejects(
		pending,
		/Chrome exited \(1\): failed launch/,
	);
	browser.stderr.write("failed launch");
	browser.exitCode = 1;
	browser.emit("exit", 1, null);
	browser.emit("close");
	await rejected;
	await assert.rejects(cdp.command("Page.enable"), /failed launch/);
	assert.equal(cdp.lastMethod, "Target.createTarget");
	assert.equal(cdp.stderr, "failed launch");
	await cdp.close();
});

test("event handlers can await replies and their failures stop pending work", async () => {
	const { browser, cdp } = browserFixture(async () => {
		await cdp.command("Input.dispatchKeyEvent");
		throw new Error("input dispatch failed");
	});
	const waiting = cdp.command("Runtime.evaluate");
	const rejected = assert.rejects(waiting, /input dispatch failed/);
	browser.stdio[4].write('{"method":"Runtime.bindingCalled","params":{}}\0');
	browser.stdio[4].write('{"id":2,"result":{}}\0');
	await rejected;
	await assert.rejects(cdp.command("Page.enable"), /input dispatch failed/);
	await cdp.close();
});
