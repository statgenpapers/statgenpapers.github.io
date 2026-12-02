"""Browser check of the readers page, against the local emulators only (the prototype is not on the live site):

  cd firebase && npx firebase emulators:exec --only firestore,auth --project demo-statgenpapers \
    "cd .. && uv run --with playwright python dev/readers_check.py   # (pin playwright to the installed browser if needed)"

Two browsers: alice is listed as "Ada L" and marks two papers; bob is listed as "Bo". Screenshots go to
.cache/readers-check/.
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

    # alice: two papers of the latest month
    for i in range(2):
        a.locator("li.paper .up[aria-pressed=false]").first.click()
        a.wait_for_timeout(600)

    def list_as(page, handle, name, expect_error=None):
        page.goto(f"{url}?user={handle}")
        page.get_by_role("link", name="be listed").click()
        page.fill(".user form input", name)
        page.click(".user form button[type=submit]")
        if expect_error:
            expect(page.locator(".user form .hint")).to_contain_text(expect_error, timeout=10000)
        else:
            expect(page.locator(".user")).to_contain_text(f"as {name}", timeout=15000)

    list_as(a, "alice", "alice", expect_error="not your handle")
    list_as(a, "alice", "Ada L")
    list_as(b, "bob", "ada l", expect_error="already")
    list_as(b, "bob", "Bo")

    # alice marks a third paper after listing: her row moves by one
    a.goto(url)
    expect(a.locator("li.paper .up:not([disabled])").first).to_be_visible(timeout=30000)
    a.locator("li.paper .up[aria-pressed=false]").first.click()
    a.wait_for_timeout(1500)

    for page, me in ((a, "Ada L"), (b, "Bo")):
        page.goto(url)
        page.click("#readers-open")
        expect(page.locator(".readers-table tbody tr")).to_have_count(2, timeout=15000)
        rows = page.locator(".readers-table tbody tr").all_inner_texts()
        print(me, rows)
        mine = page.locator(".readers-table tr.me")
        expect(mine).to_contain_text(f"{me} (you)")
        expect(mine.locator("a")).to_have_count(2)  # your counts link to your pages
        expect(page.locator(".readers-table tr:not(.me) a")).to_have_count(0)  # nobody else's do
        assert "alice" not in page.inner_text("main") and "bob" not in page.inner_text("main").replace("Bo", ""), "a handle shows"
    ada = a.locator(".readers-table tr.me td").all_inner_texts()
    assert ada[-1] == "3" and ada[-2] == "0", f"Ada's row: {ada}"
    a.screenshot(path=OUT / "readers.png")
    a.locator(".readers-table tr.me td a").last.click()
    expect(a.locator(".marks li.mark")).to_have_count(3, timeout=15000)
    a.goto(f"{url}?user=alice")
    expect(a.locator(".user")).to_contain_text("as Ada L", timeout=15000)
    a.screenshot(path=OUT / "handle-page.png")

    # leaving removes the row
    b.goto(f"{url}?user=bob")
    b.get_by_role("link", name="leave").click()
    expect(b.locator(".user")).to_contain_text("not listed", timeout=10000)
    b.goto(f"{url}?readers")
    expect(b.locator(".readers-table tbody tr")).to_have_count(1, timeout=15000)
    b.screenshot(path=OUT / "readers-not-listed.png")
    a.set_viewport_size({"width": 390, "height": 700})
    a.goto(f"{url}?readers")
    expect(a.locator(".readers-table tbody tr")).to_have_count(1, timeout=15000)
    a.screenshot(path=OUT / "readers-phone.png")

    if errors:
        sys.exit(f"page errors: {errors}")
    print("readers check passed")
