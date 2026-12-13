// SPDX-License-Identifier: MIT
// Optional integration test. Start node local/run.mjs --camera first.
// A fresh browser profile and Chrome's generated video source keep this
// independent of the host webcam, permissions and saved phones.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const apk = readFileSync(new URL("../../local-data/camera-check.apk", import.meta.url));
const { chromium } = await import(process.env.PLAYWRIGHT_PATH || "playwright");
const browser = await chromium.launch({
	channel: "chrome",
	args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--enable-unsafe-swiftshader"],
});
try {
	const page = await browser.newPage({ viewport: { width: 1450, height: 950 } });
	const errors = [];
	page.on("pageerror", e => errors.push(e.message));
	page.on("dialog", async dialog => {
		if (dialog.type() !== "confirm") errors.push(dialog.message());
		await dialog.accept();
	});
	await page.addInitScript(() => {
		window.tracks = [];
		const devices = navigator.mediaDevices;
		const capture = devices.getUserMedia.bind(devices);
		devices.getUserMedia = async opts => {
			const stream = await capture(opts);
			window.tracks.push(...stream.getTracks());
			return stream;
		};
	});
	const click = name => page.getByRole("button", { name, exact: true }).click({ timeout: 180000 });
	async function shell(script, input) {
		const r = await page.evaluate(({ script, input }) => window.vm.exec("/system/bin/sh", ["-c", script], {
			user: 0, input, signal: AbortSignal.timeout(60000),
		}), { script, input });
		assert.equal(r.exitCode, 0, r.stdout + r.stderr);
		return r.stdout;
	}

	await page.goto("http://127.0.0.1:8497/");
	await page.getByRole("button", { name: /^Start( Android)?$/i }).first().click({ timeout: 90000 });
	await click("Set up camera");
	await page.getByRole("button", { name: "Start camera" }).waitFor({ timeout: 190000 });
	assert.equal(await page.evaluate(() => tracks.length), 0);
	console.log("Camera setup completed without requesting media");
	await shell("pm install -g -r -S " + apk.length, new Uint8Array(apk));
	for (let run = 1; run <= 2; run++) {
		await click("Start camera");
		await page.getByRole("button", { name: "Stop camera" }).waitFor();
		assert.deepEqual(await page.evaluate(() => tracks.filter(t => t.readyState === "live").map(t => t.kind)), ["video"]);
		await shell("am start -S -W -n dev.wasmdroid.camera/.CameraCheck");
		const log = await shell("sleep 4; logcat --pid=$(pidof dev.wasmdroid.camera) -d -s CameraCheck:I");
		const checksums = new Set([...log.matchAll(/CRC32 ([0-9a-f]+)/g)].map(m => m[1]));
		assert.ok(checksums.size >= 2 && /preview [1-9]/.test(log), log);
		console.log("Run", run, log.trim().split("\n").slice(-2).join("\n"));
		if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
		await click("Stop camera");
		await page.getByRole("button", { name: "Start camera" }).waitFor();
		assert.ok(await page.evaluate(() => tracks.every(t => t.readyState === "ended")));
		await shell("sleep 1; test ! -e /dev/video0 && dumpsys media.camera | grep 'Number of camera devices: 0'");
	}
	assert.deepEqual(errors, []);
	console.log("Camera stopped, reconnected and released");
} finally {
	await browser.close();
}
