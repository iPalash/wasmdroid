// SPDX-License-Identifier: MIT
// Optional local page module for the pinned Android 17 release. The page
// exposes its running kernel as window.vm. Both services run as cameraserver.
const SH = "/system/bin/sh";
const WIDTH = 640, HEIGHT = 480, FPS = 15;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function shell(vm, script, input, signal = AbortSignal.timeout(30000)) {
	const r = await vm.exec(SH, ["-c", script], { user: 0, input, signal });
	if (r.exitCode !== 0) throw new Error(r.stderr.trim() || "Android camera setup failed.");
	return r.stdout.trim();
}

function service(vm, lib, binary) {
	return vm.spawn(SH, ["-c", `export LD_PRELOAD=${lib}; exec ${binary}`], { user: 1047, pty: false });
}

// The stock snapshot has neither camera manifest. Touching the unchanged
// APEX list asks libvintf to re-read the manifests. kwtty resolves numeric
// users through /etc/passwd. The Android framework creates CameraServiceProxy
// only at startup, so a stock phone needs one framework restart.
const INSTALL = `set -e
[ "$(getprop ro.build.version.sdk)" = 37 ] || { echo "Requires Android 17" >&2; exit 1; }
cd /
umask 022
tar -xf -
grep -q '^system_wd_camera:x:1047:' /etc/passwd ||
	printf 'system_wd_camera:x:1047:1047:camera:/:/system/bin/sh\\n' >> /etc/passwd
touch -c /apex/apex-info-list.xml
setprop config.disable_cameraservice false`;

export async function prepare(vm, onExit) {
	const response = await fetch("/camera.tar");
	if (!response.ok) throw new Error("Camera files unavailable. Restart the local server with --camera.");
	await shell(vm, INSTALL, new Uint8Array(await response.arrayBuffer()));
	const server = await service(vm, "libwasmdroid_surface.so", "/system/bin/cameraserver");
	await server.stdout.cancel();
	const error = new Response(server.stderr).text().catch(() => "");
	try {
		await shell(vm, `for i in $(seq 1 20); do
	service check media.camera | grep -q ': found' && exit 0
	sleep .5
done
echo "Android camera service did not start" >&2; exit 1`);
		await shell(vm, `if ! service check media.camera.proxy | grep -q ': found'; then
	setprop ctl.restart zygote || exit 1
fi
until service check media.camera.proxy | grep -q ': found' &&
	cmd activity get-started-user-state 0 | grep -q RUNNING_UNLOCKED &&
	dumpsys media.camera | grep 'Allowed user IDs: 0' >/dev/null; do sleep 1; done`, undefined, AbortSignal.timeout(180000));
	} catch (e) {
		server.kill();
		throw new Error((await error).trim() || e.message);
	}
	server.ended.then(onExit, onExit);
}

export function crop(width, height) {
	const scale = Math.min(width / WIDTH, height / HEIGHT);
	const w = scale * WIDTH, h = scale * HEIGHT;
	return [(width - w) / 2, (height - h) / 2, w, h];
}

// Only reply to DQBUF requests. At most one JPEG is in flight and the
// Android provider is the only consumer. No Wisp, host file or DCIM copy.
export async function pump(provider, video, signal) {
	const canvas = document.createElement("canvas");
	canvas.width = WIDTH;
	canvas.height = HEIGHT;
	const ctx = canvas.getContext("2d", { alpha: false });
	const writer = provider.stdin.getWriter();
	let next = 0;
	try {
		for await (const requests of provider.stdout) {
			for (const byte of requests) {
				if (byte !== 70) throw new Error("Unexpected camera request.");
				const delay = next - performance.now();
				if (delay > 0) await sleep(delay);
				signal.throwIfAborted();
				next = performance.now() + 1000 / FPS;
				ctx.drawImage(video, ...crop(video.videoWidth, video.videoHeight), 0, 0, WIDTH, HEIGHT);
				const jpeg = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.82));
				if (!jpeg?.size || jpeg.size > 512 * 1024) throw new Error("Could not encode camera frame.");
				const packet = new Uint8Array(4 + jpeg.size);
				new DataView(packet.buffer).setUint32(0, jpeg.size, true);
				packet.set(new Uint8Array(await jpeg.arrayBuffer()), 4);
				signal.throwIfAborted();
				await writer.write(packet);
			}
		}
	} finally {
		writer.releaseLock();
	}
}

// getUserMedia has no abort API. Let Cancel return immediately and stop
// the tracks if permission is eventually granted to the old request.
export function requestCamera(signal) {
	signal.throwIfAborted();
	const request = navigator.mediaDevices.getUserMedia({
		audio: false, video: { width: { ideal: WIDTH }, height: { ideal: HEIGHT }, frameRate: { ideal: FPS } },
	});
	const cancelled = new Promise((_, reject) => {
		signal.addEventListener("abort", () => {
			request.then(stream => stream.getTracks().forEach(track => track.stop()), () => {});
			reject(signal.reason);
		}, { once: true });
	});
	return Promise.race([request, cancelled]);
}

export async function shareCamera(vm, controller, live) {
	const { signal } = controller;
	const video = document.createElement("video");
	video.muted = video.playsInline = true;
	const stream = await requestCamera(signal);
	let provider, created = false;
	function stop() {
		stream.getTracks().forEach(track => track.stop());
		video.srcObject = null;
		provider?.kill();
	}
	try {
		signal.throwIfAborted();
		signal.addEventListener("abort", stop, { once: true });
		stream.getVideoTracks()[0].onended = () => controller.abort();
		video.srcObject = stream;
		await video.play();
		signal.throwIfAborted();
		await shell(vm, "set -Ce; umask 077; : > /dev/video0; chown 1047:1047 /dev/video0");
		created = true;
		signal.throwIfAborted();
		provider = await service(vm, "libwasmdroid_camera.so", "/vendor/bin/hw/android.hardware.camera.provider-V1-external-service");
		const error = new Response(provider.stderr).text().catch(() => "");
		signal.throwIfAborted();
		// Read the whole dump. Closing the pipe early can kill the provider
		// with SIGPIPE while it writes its portion of the report.
		const frames = pump(provider, video, signal).then(async () => {
			if (!signal.aborted) throw new Error((await error).trim() || "Android disconnected the camera.");
		});
		const timeout = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
		await Promise.race([frames, shell(vm, `until dumpsys media.camera | grep 'Number of camera devices: 1' >/dev/null; do sleep .3; done`, undefined, timeout)]);
		signal.throwIfAborted();
		live();
		await frames;
	} finally {
		signal.removeEventListener("abort", stop);
		stop();
		if (created) await shell(vm, "rm -f /dev/video0");
	}
}

function mount(vm, terminal) {
	const style = document.createElement("style");
	style.textContent = `
		#android[data-layout="wide"] #row-term { grid-column: 1; }
		#android[data-layout="wide"] #row-camera { grid-area: term; grid-column: 2; margin-top: 8px; }
		#row-camera[aria-pressed="true"] { background: #ae202c; color: white; }
		#row-camera span { line-height: 1.2; }
	`;
	document.head.append(style);
	const button = document.createElement("button");
	button.type = "button";
	button.id = "row-camera";
	button.className = terminal.className;
	button.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
		<path d="M3 6.5h4L9 4h6l2 2.5h4a1 1 0 0 1 1 1V19a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V7.5a1 1 0 0 1 1-1Z"/>
		<circle cx="12" cy="13" r="4"/></svg><span aria-live="polite"></span>`;
	terminal.after(button);
	let ready = false, session, settingUp = false, ended = false;
	function show(label, disabled = false) {
		button.querySelector("span").textContent = label;
		button.disabled = disabled || ended;
		button.setAttribute("aria-pressed", String(!!session));
	}
	const idle = () => show(ready ? "Start camera" : "Set up camera");
	function stop() {
		session?.abort();
	}
	vm.exited.then(() => {
		ended = true;
		stop();
		show("Camera off");
	});
	document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); });
	window.addEventListener("pagehide", stop);
	document.addEventListener("click", e => {
		if ((settingUp || session) && e.target.closest("#row-save, #row-download, #room-download, #save")) {
			e.preventDefault();
			e.stopImmediatePropagation();
			alert(settingUp ? "Wait for camera setup to finish before saving." : "Stop the camera before saving this phone.");
		}
		if (e.target.closest("#row-off, #restart, #stop")) stop();
	}, true);
	button.onclick = async () => {
		if (session) return stop();
		if (document.hidden || document.querySelector('#row-save[aria-busy="true"]')) return;
		if (!navigator.mediaDevices?.getUserMedia) return alert("Camera access needs a supported browser on localhost or HTTPS.");
		if (!ready) {
			if (!confirm("Set up the Android camera? This installs the camera services in this phone and restarts Android apps once. Save open work first. The webcam stays off until you press Start camera.")) return;
			settingUp = true;
			show("Restarting apps…", true);
			try {
				await prepare(vm, () => { ready = false; stop(); idle(); });
				ready = true;
			} catch (e) {
				if (!ended) alert("Camera setup failed. " + e.message);
			}
			settingUp = false;
			idle();
			return;
		}
		session = new AbortController();
		show("Cancel camera");
		try {
			await shareCamera(vm, session, () => show("Stop camera"));
		} catch (e) {
			if (!session.signal.aborted) alert(e.name === "NotAllowedError" ? "Camera access denied. Allow camera access in your browser, then try again." : e.message);
		} finally {
			session = null;
			idle();
		}
	};
	idle();
}

if (typeof window !== "undefined") {
	const timer = setInterval(() => {
		const terminal = document.querySelector("#row-term:enabled");
		if (!window.vm || !terminal) return;
		clearInterval(timer);
		mount(window.vm, terminal);
	}, 500);
}
