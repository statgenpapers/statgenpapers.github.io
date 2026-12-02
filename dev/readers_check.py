"""Browser check of the readers page, against the local emulators only (the prototype is not on the live site):

  cd firebase && npx firebase emulators:exec --only firestore,auth --project demo-statgenpapers \
    "cd .. && uv run --with playwright python dev/readers_check.py"

Two browsers: alice marks three papers, bob one; each is listed by handle. Screenshots go to .cache/readers-check/.
"""
import functools
import http.server
import shutil
import sys
import tempfile
import threading
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / ".cache" / "readers-check"


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
    shutil.copytree(ROOT / "site", tmp, dirs_exist_ok=True)
    app = Path(tmp) / "app.js"
    for old, new in [
        ("user = auth.getAuth(app);", 'user = auth.getAuth(app); auth.connectAuthEmulator(user, "http://127.0.0.1:9099", { disableWarnings: true });'),
        ("db = fb.initializeFirestore(app, { experimentalForceLongPolling: true });",
         'db = fb.initializeFirestore(app, { experimentalForceLongPolling: true }); fb.connectFirestoreEmulator(db, "127.0.0.1", 8085);'),
        ('projectId: "statgenpapers"', 'projectId: "demo-statgenpapers"')]:
        assert old in app.read_text(), "app.js changed: update the emulator patch"
        app.write_text(app.read_text().replace(old, new))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=tmp))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/"
    OUT.mkdir(parents=True, exist_ok=True)

    errors, pages = [], []
    for handle in ("alice", "bob"):
        context = pw.chromium.launch_persistent_context(Path(tmp) / f"profile-{handle}", device_scale_factor=2,
                                                        viewport={"width": 900, "height": 700})
        page = context.pages[0]
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("dialog", lambda d: d.accept())
        page.goto(url)
        expect(page.locator("li.paper .up:not([disabled])").first).to_be_visible(timeout=30000)
        page.click("#login-open")
        page.fill("#login-handle", handle)
        page.click("#login button[type=submit]")
        pages.append(page)
    a, b = pages

    def mark(page, n):
        for _ in range(n):
            page.locator("li.paper .up[aria-pressed=false]").first.click()
            page.wait_for_timeout(800)

    mark(a, 3)  # the first write lists alice (a recount), the next ones move her row by a step
    mark(b, 1)
    a.wait_for_timeout(1500)

    for page, me in ((a, "alice"), (b, "bob")):
        page.goto(url)
        page.click("#contributors-open")
        expect(page.locator(".readers-table tbody tr")).to_have_count(2, timeout=15000)
        print(me, page.locator(".readers-table tbody tr").all_inner_texts())
        mine = page.locator(".readers-table tr.me")
        expect(mine).to_contain_text(f"{me} (you)")
        expect(mine.locator("a")).to_have_count(2)  # your counts link to your pages
    rows = a.locator(".readers-table tbody tr").all_inner_texts()
    assert rows == ["1\talice (you)\t0\t3", "2\tbob\t0\t1"], rows
    a.screenshot(path=OUT / "readers.png")
    a.locator(".readers-table tr.me td a").last.click()
    expect(a.locator(".marks li.mark")).to_have_count(3, timeout=15000)

    # taking back an interest moves the row back
    a.locator(".marks .unmark").first.click()
    a.wait_for_timeout(1500)
    a.goto(f"{url}?contributors")
    expect(a.locator(".readers-table tr.me")).to_contain_text("2", timeout=15000)
    assert a.locator(".readers-table tr.me td").all_inner_texts()[-1] == "2"
    a.set_viewport_size({"width": 390, "height": 700})
    a.goto(f"{url}?contributors")
    expect(a.locator(".readers-table tbody tr")).to_have_count(2, timeout=15000)
    a.screenshot(path=OUT / "readers-phone.png")

    if errors:
        sys.exit(f"page errors: {errors}")
    print("readers check passed")
