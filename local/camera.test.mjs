// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { serveLocal } from "./serve-local.mjs";
import { crop, requestCamera, pump } from "../camera/browser.mjs";

test("only camera mode serves the controls and archive, leaving the verified page intact", async t => {
	const site = mkdtempSync(path.join(tmpdir(), "wasmdroid-camera-"));
	t.after(() => rmSync(site, { recursive: true, force: true }));
	const index = path.join(site, "index.html"), archive = path.join(site, "test.tar");
	const page = "<html><body>Android</body></html>";
	writeFileSync(index, page);
	writeFileSync(archive, "camera files");
	for (const camera of [undefined, archive]) {
		const server = await serveLocal({ site, port: 0, bucket: {}, camera });
		try {
			const get = url => fetch(`http://127.0.0.1:${server.address().port}${url}`);
			for (const url of ["/", "/index.html", "/android.html"]) {
				const r = await get(url);
				assert.equal((await r.text()).includes('src="/camera.mjs"'), !!camera);
				if (camera) assert.equal(r.headers.get("cross-origin-embedder-policy"), "require-corp");
			}
			assert.equal((await get("/camera.mjs")).status, camera ? 200 : 404);
			const result = await get("/camera.tar");
			assert.equal(result.status, camera ? 200 : 404);
			if (camera) assert.equal(await result.text(), "camera files");
		} finally {
			server.closeAllConnections();
			server.close();
		}
	}
	assert.equal(readFileSync(index, "utf8"), page);
});

test("crop centers a 4:3 frame without stretching", () => {
	assert.deepEqual(crop(640, 480), [0, 0, 640, 480]);
	assert.deepEqual(crop(1280, 720), [160, 0, 960, 720]);
	assert.deepEqual(crop(480, 640), [0, 140, 480, 360]);
});

test("cancelling a pending video-only prompt releases any late grant", async t => {
	const grant = Promise.withResolvers();
	const controller = new AbortController();
	const track = { stop: t.mock.fn() };
	const getUserMedia = t.mock.fn(() => grant.promise);
	Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
	t.after(() => delete navigator.mediaDevices);
	const pending = requestCamera(controller.signal);
	controller.abort();
	await assert.rejects(pending, { name: "AbortError" });
	assert.equal(getUserMedia.mock.calls[0].arguments[0].audio, false);
	grant.resolve({ getTracks: () => [track] });
	await grant.promise;
	assert.equal(track.stop.mock.callCount(), 1);
});

test("one HAL request gets one length-prefixed JPEG, unexpected requests fail", async t => {
	const jpeg = new Blob([Uint8Array.of(255, 216, 255, 217)]);
	const drawImage = t.mock.fn();
	globalThis.document = { createElement: () => ({
		getContext: () => ({ drawImage }),
		toBlob: (done, type) => { assert.equal(type, "image/jpeg"); done(jpeg); },
	}) };
	t.after(() => delete globalThis.document);
	const writes = [];
	const provider = {
		stdin: new WritableStream({ write: bytes => writes.push(bytes) }),
		stdout: [Uint8Array.of(70, 33)],
	};
	await assert.rejects(pump(provider, { videoWidth: 640, videoHeight: 480 }, new AbortController().signal), /Unexpected/);
	assert.equal(drawImage.mock.callCount(), 1);
	assert.deepEqual(writes, [Uint8Array.of(4, 0, 0, 0, 255, 216, 255, 217)]);
	assert.equal(provider.stdin.locked, false);
});
