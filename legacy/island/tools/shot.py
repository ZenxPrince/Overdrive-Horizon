#!/usr/bin/env python3
"""Render a page in headless Chrome and wait for it to POST its screenshots.

This is how every agent verifies its own work visually, in parallel, without
fighting over a shared browser.

  python3 tools/shot.py tests/sky.html --shots hero,wide --label v3

  - clears the target PNGs so a stale file can never be mistaken for success
  - boots Chrome headless with a private profile (safe to run many at once)
  - polls captures/ until every expected PNG plus the run report appears
  - prints the page's console errors and exits non-zero if any occurred

Exit codes: 0 ok, 1 page reported JS errors, 2 timeout / missing shots,
3 Chrome could not start.
"""

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CAPTURES = os.path.join(ROOT, "captures")

CHROME_CANDIDATES = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    shutil.which("google-chrome") or "",
    shutil.which("chromium") or "",
]


def find_chrome():
    for path in CHROME_CANDIDATES:
        if path and os.path.exists(path):
            return path
    return None


def server_up(port):
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d/index.html" % port, timeout=2):
            return True
    except Exception:
        return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("page", help="path under the project root, e.g. tests/sky.html")
    ap.add_argument("--shots", default="", help="comma list of shot names to request")
    ap.add_argument("--expect", default="",
                    help="comma list of PNG stems to wait for; defaults to <prefix><shot>")
    ap.add_argument("--prefix", default="", help="filename prefix the page uses")
    ap.add_argument("--label", default="", help="suffix appended to every filename")
    ap.add_argument("--report", default="", help="report stem to wait for")
    ap.add_argument("--port", type=int, default=8099)
    ap.add_argument("--width", type=int, default=1600)
    ap.add_argument("--height", type=int, default=900)
    ap.add_argument("--warm", type=int, default=80)
    ap.add_argument("--timeout", type=float, default=180.0)
    ap.add_argument("--extra", default="", help="extra query string, e.g. 'seed=7&tod=sunset'")
    ap.add_argument("--keep-log", action="store_true")
    args = ap.parse_args()

    chrome = find_chrome()
    if not chrome:
        print("FAIL: no Chrome/Chromium found", file=sys.stderr)
        return 3

    if not server_up(args.port):
        print("FAIL: dev server not responding on port %d.\n"
              "      start it with:  python3 tools/serve.py %d"
              % (args.port, args.port), file=sys.stderr)
        return 3

    os.makedirs(CAPTURES, exist_ok=True)

    shots = [s.strip() for s in args.shots.split(",") if s.strip()]
    if args.expect:
        expected = [s.strip() for s in args.expect.split(",") if s.strip()]
    else:
        suffix = ("_" + args.label) if args.label else ""
        expected = [args.prefix + s + suffix for s in shots]

    # Clear stale outputs so we can never read last iteration's picture.
    for stem in expected:
        p = os.path.join(CAPTURES, stem + ".png")
        if os.path.exists(p):
            os.remove(p)
    # The page names its report <prefix><label>, so mirror that here rather than
    # making every caller remember to concatenate.
    report_stem = (args.report + args.label) if args.report else ""
    report_glob = []
    if report_stem:
        rp = os.path.join(CAPTURES, report_stem + ".report.json")
        if os.path.exists(rp):
            os.remove(rp)
        report_glob.append(rp)

    qs = ["capture=1", "w=%d" % args.width, "h=%d" % args.height, "warm=%d" % args.warm]
    if shots:
        qs.append("shots=" + ",".join(shots))
    if args.label:
        qs.append("label=" + args.label)
    if args.extra:
        qs.append(args.extra)
    url = "http://127.0.0.1:%d/%s?%s" % (args.port, args.page.lstrip("/"), "&".join(qs))

    profile = tempfile.mkdtemp(prefix="shotprof-")
    logfd, logpath = tempfile.mkstemp(prefix="shotlog-", suffix=".txt")
    cmd = [
        chrome,
        "--headless=new",
        "--disable-gpu-sandbox",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--mute-audio",
        "--hide-scrollbars",
        "--enable-unsafe-swiftshader",   # fallback if no HW GL in headless
        "--use-angle=default",
        "--enable-features=Vulkan",
        "--window-size=%d,%d" % (args.width, args.height),
        "--user-data-dir=" + profile,
        "--enable-logging=stderr",
        "--v=0",
        url,
    ]

    print("shot: %s" % url, flush=True)
    proc = subprocess.Popen(cmd, stdout=logfd, stderr=logfd,
                            start_new_session=True)

    deadline = time.time() + args.timeout
    missing = list(expected)
    rc = 2
    try:
        while time.time() < deadline:
            time.sleep(0.6)
            missing = [s for s in expected
                       if not os.path.exists(os.path.join(CAPTURES, s + ".png"))]
            reports_missing = [p for p in report_glob if not os.path.exists(p)]
            if not missing and not reports_missing:
                rc = 0
                break
            if proc.poll() is not None and missing:
                print("FAIL: Chrome exited early (code %s)" % proc.returncode,
                      file=sys.stderr)
                break
    finally:
        if proc.poll() is None:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            except Exception:
                proc.terminate()
            try:
                proc.wait(timeout=8)
            except Exception:
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                except Exception:
                    pass
        os.close(logfd)

    # Surface the page's own error report — a clean picture with a console full
    # of exceptions is not a pass.
    js_errors = []
    for stem in ([report_stem] if report_stem else []):
        p = os.path.join(CAPTURES, stem + ".report.json")
        if os.path.exists(p):
            try:
                with open(p) as fh:
                    data = json.load(fh)
                js_errors = data.get("errors", [])
                print("wrote: %s" % ", ".join(data.get("shots", [])))
            except Exception as exc:
                print("warn: unreadable report: %r" % exc)

    if missing:
        print("FAIL: missing captures: %s" % ", ".join(missing), file=sys.stderr)
        tail = ""
        try:
            with open(logpath, errors="replace") as fh:
                lines = [l for l in fh.read().splitlines()
                         if "ERROR" in l or "Uncaught" in l or "WebGL" in l
                         or "FATAL" in l or "gl_" in l]
            tail = "\n".join(lines[-25:])
        except Exception:
            pass
        if tail:
            print("--- chrome log ---\n%s" % tail, file=sys.stderr)
        rc = 2

    if js_errors:
        print("FAIL: %d JS error(s) on the page:" % len(js_errors), file=sys.stderr)
        for e in js_errors[:12]:
            print("  - %s" % str(e)[:400], file=sys.stderr)
        rc = 1

    if rc == 0:
        sizes = []
        for stem in expected:
            p = os.path.join(CAPTURES, stem + ".png")
            sizes.append("%s (%.0f KB)" % (stem + ".png", os.path.getsize(p) / 1024))
        print("OK: %s" % ", ".join(sizes))

    shutil.rmtree(profile, ignore_errors=True)
    if args.keep_log:
        print("chrome log: %s" % logpath)
    else:
        try:
            os.remove(logpath)
        except Exception:
            pass
    return rc


if __name__ == "__main__":
    sys.exit(main())
