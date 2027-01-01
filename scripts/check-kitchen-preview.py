"""Local browser UI smoke; normal demo login, read-only synthetic order response."""
import argparse
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
from tempfile import TemporaryDirectory
from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]
p = argparse.ArgumentParser()
p.add_argument("--chromium", default=shutil.which("chromium"))
p.add_argument("--screenshots", type=Path, required=True)
args = p.parse_args()
args.screenshots.mkdir(exist_ok=True, parents=True)
username = "fixture-kds-" + secrets.token_hex(6)
password = secrets.token_hex(24)
env = dict(os.environ, DEMO_STORE_LONGXU_USER=username, DEMO_STORE_LONGXU_PASS=password, DEMO_MODE="1")
entry = """import {createDemoServer} from './server/index.mjs';
const s=createDemoServer({db:process.argv[1],env:{DEMO_MODE:'1',DEMO_STORE_LONGXU_USER:process.env.DEMO_STORE_LONGXU_USER,DEMO_STORE_LONGXU_PASS:process.env.DEMO_STORE_LONGXU_PASS},storageBackend:'json',
now:()=>new Date('2027-01-01T04:00:00Z')});
s.listen(0,'127.0.0.1',()=>console.log(s.address().port));"""
orders = []
for i, status in enumerate(["paid", "preparing", "ready", "pending_payment", "completed", "refunded"], 1):
    orders.append(dict(id=f"example-{i}", number=f"[示例] K{i:03}", storeId="longxu",
        pickupNo=f"A{i:03}", status=status, diningType="dine_in", tableNo="08",
        channel="pos", totalFen=2300, createdAt="2027-01-01T04:00:00Z",
        items=[dict(name="招牌鲜汤牛肉河粉", qty=2, sizeName="大碗", toppingNames=["卤蛋"])],
        note="少辣 <备注>"))
with TemporaryDirectory() as db, subprocess.Popen(
    ["node", "--input-type=module", "-e", entry, str(Path(db)/"sample.json")],
    cwd=root, stdout=subprocess.PIPE, text=True, env=env,
) as server:
    try:
        port = int(server.stdout.readline().strip())
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=args.chromium, headless=True)
            for tag,w,h in [("desktop",1280,900),("mobile-web",390,844)]:
                context = browser.new_context(viewport={"width":w,"height":h},locale="zh-CN")
                page = context.new_page()
                errors, requests = [], []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.on("request", lambda r: requests.append((r.method,r.url)))
                page.goto(f"http://127.0.0.1:{port}/store")
                expect(page.locator("#store-login")).to_be_visible()
                def fixture(route):
                    # The existing API authenticates normally; replace only a successful
                    # local read with labeled synthetic fixtures, never write any orders.
                    result = route.fetch()
                    assert result.status == 200
                    route.fulfill(response=result, json={"orders":orders})
                page.route("**/api/orders?storeId=longxu",fixture)
                page.locator('[name="storeId"]').select_option("longxu")
                page.locator('[name="username"]').fill(username)
                page.locator('[name="password"]').fill(password)
                page.locator("#store-login button[type=submit]").click()
                summary = page.locator(".kds-snapshot")
                expect(summary).to_be_visible()
                expect(summary.locator(".kds-counts strong")).to_have_text(["1 单","1 单","1 单"])
                expect(summary).to_contain_text("未联接打印机")
                tickets = page.locator(".kds-ticket")
                expect(tickets).to_have_count(3)
                before = len(requests)
                tickets.first.locator("summary").click()
                paper = tickets.first.locator(".kds-paper")
                expect(paper).to_be_visible()
                expect(paper).to_contain_text("[示例] K001")
                expect(paper).to_contain_text("取餐号 A001 · 堂食 · 桌号 08")
                expect(paper).to_contain_text("招牌鲜汤牛肉河粉 × 2（大碗 / 卤蛋）")
                expect(paper).to_contain_text("少辣 <备注>")
                expect(paper).to_contain_text("无打印回执")
                assert paper.locator("备注").count() == 0
                assert len(requests) == before, "opening preview sent a request"
                assert not [r for r in requests if r[0] not in ["GET","HEAD"] and "/api/auth/store/login" not in r[1]], "unexpected business write"
                if tag=="desktop":
                    summary.evaluate("el=>window.scrollTo(0,window.scrollY+el.getBoundingClientRect().top-100)")
                    page.screenshot(path=args.screenshots/"XW-kitchen-desktop.png",animations="disabled")
                else:
                    tickets.first.evaluate("el=>window.scrollTo(0,window.scrollY+el.getBoundingClientRect().top-110)")
                    page.screenshot(path=args.screenshots/"XW-kitchen-mobile-web.png",animations="disabled")
                assert not errors,errors
                print("PASS",tag,"existing demo login, synthetic read only; three active stages and paper previews, escaped text, no business writes")
                context.close()
            browser.close()
    finally:
        server.terminate()
        server.wait(timeout=8)
