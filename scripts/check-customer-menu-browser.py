"""Real browser smoke test for the local demo only. Needs Playwright Python + Chromium."""
import argparse
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser()
parser.add_argument("--chromium", default=shutil.which("chromium"))
parser.add_argument("--screenshots", type=Path)
args = parser.parse_args()
if args.screenshots:
    args.screenshots.mkdir(parents=True, exist_ok=True)
entry = """import {createDemoServer} from './server/index.mjs';
const s=createDemoServer({db:process.argv[1],env:{DEMO_MODE:'1'},storageBackend:'json',
now:()=>new Date('2027-01-01T04:00:00Z')});
s.listen(0,'127.0.0.1',()=>console.log(s.address().port));"""
with TemporaryDirectory() as db, subprocess.Popen(
    ["node", "--input-type=module", "-e", entry, str(Path(db)/"sample.json")],
    cwd=ROOT, stdout=subprocess.PIPE, text=True,
) as server:
    try:
        port = int(server.stdout.readline().strip())
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=args.chromium, headless=True)
            for tag, width, height in [("desktop", 1280, 800), ("mobile-web", 390, 844)]:
                context = browser.new_context(viewport={"width": width, "height": height}, locale="zh-CN")
                page = context.new_page()
                errors, requests = [], []
                page.on("pageerror", lambda exc: errors.append(str(exc)))
                page.on("request", lambda req: requests.append((req.method, req.url)))
                page.goto(f"http://127.0.0.1:{port}/")
                tools = page.get_by_role("region", name="本店菜单筛选")
                expect(tools).to_be_visible()
                title = page.locator(".product-card:visible .product-name")
                query = page.get_by_role("searchbox", name="找一碗河粉")
                clear = page.get_by_role("button", name="清除筛选")
                count = tools.get_by_role("status")
                expect(count).to_have_text("4 / 4 款")
                expect(clear).to_be_disabled()
                before_filter = len(requests)
                # A filter must hide the form, not discard its existing options.
                tomato = page.locator('form[data-id="tomato-pho"]')
                tomato.locator('select[name=size]').select_option("large")
                tomato.locator('input[value="egg"]').check()
                page.get_by_role("button", name="梧州干捞", exact=True).click()
                expect(title).to_have_text(["酸笋肉末干捞粉"])
                query.fill("番茄")
                expect(count).to_have_text("0 / 4 款")
                expect(tools.get_by_text("没有匹配的河粉。", exact=False)).to_be_visible()
                page.get_by_role("button", name="全部分类", exact=True).click()
                expect(title).to_have_text(["番茄鲜汤河粉"])
                expect(tomato.locator("select")).to_have_value("large")
                expect(tomato.locator('input[value="egg"]')).to_be_checked()
                query.fill(" 加牛肉 ")
                expect(count).to_have_text("3 / 4 款")
                expect(page.locator('form[data-id="mushroom-pho"]')).to_be_hidden()
                clear.click()
                expect(title).to_have_count(4)
                expect(query).to_be_focused()
                page.get_by_role("button", name="梧州干捞", exact=True).click()
                expect(count).to_have_text("1 / 4 款")
                assert not [u for m,u in requests[before_filter:] if "/api/" in u], "filter requested data"
                if args.screenshots:
                    page.locator("#menu").evaluate("el => window.scrollTo({top:window.scrollY+el.getBoundingClientRect().top-105,behavior:'instant'})")
                    page.screenshot(path=args.screenshots/f"XW-menu-{tag}.png", animations="disabled")
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), page.evaluate("""() => [...document.querySelectorAll('body *')].filter(el=> el.getBoundingClientRect().right > innerWidth+1).slice(0,15).map(el=>[el.tagName,el.id,el.className,Math.round(el.getBoundingClientRect().right)])""")
                page.locator("#store").select_option("wanxiu")
                expect(tools).to_be_visible()
                expect(query).to_have_value("")
                expect(count).to_have_text("4 / 4 款")
                expect(page.get_by_role("button", name="全部分类", exact=True)).to_have_attribute("aria-pressed","true")
                assert not [m for m,u in requests if m not in ["GET","HEAD"]], "browsing wrote business data"
                assert not errors, errors
                print(f"PASS {tag}: catalog, category, search, intersection, empty, preserved options, topping, clear, new store; no writes")
                context.close()
            browser.close()
    finally:
        server.terminate()
        server.wait(timeout=8)
