"""Local HQ marketing display smoke; no user/coupon writes. Requires Playwright."""
import argparse
import os
from pathlib import Path
import secrets
import shutil
import subprocess
from tempfile import TemporaryDirectory
from playwright.sync_api import expect, sync_playwright

p=argparse.ArgumentParser()
p.add_argument("--chromium",default=shutil.which("chromium"))
p.add_argument("--screenshot",type=Path,required=True)
a=p.parse_args()
user="fixture-marketing-"+secrets.token_hex(6)
pw=secrets.token_hex(24)
env=dict(os.environ, DEMO_HQ_USER=user, DEMO_HQ_PASS=pw)
entry="""import {createDemoServer} from './server/index.mjs';
const s=createDemoServer({db:process.argv[1],env:{DEMO_MODE:'1',DEMO_HQ_USER:process.env.DEMO_HQ_USER,DEMO_HQ_PASS:process.env.DEMO_HQ_PASS},storageBackend:'json',now:()=>new Date('2027-01-01T04:00:00Z')});
s.listen(0,'127.0.0.1',()=>console.log(s.address().port));"""
with TemporaryDirectory() as tmp, subprocess.Popen(
    ["node","--input-type=module","-e",entry,str(Path(tmp)/"sample.json")],
    cwd=Path(__file__).resolve().parents[1], env=env, stdout=subprocess.PIPE,text=True
) as server:
    try:
        port=int(server.stdout.readline().strip())
        with sync_playwright() as playwright:
            browser=playwright.chromium.launch(executable_path=a.chromium,headless=True)
            page=browser.new_page(viewport={"width":1440,"height":1000},locale="zh-CN")
            requests,errors=[],[]
            page.on("pageerror",lambda e:errors.append(str(e)))
            page.on("request",lambda r:requests.append((r.method,r.url)))
            page.goto(f"http://127.0.0.1:{port}/hq")
            page.locator('#hq-login [name="username"]').fill(user)
            page.locator('#hq-login [name="password"]').fill(pw)
            page.locator("#hq-login button[type=submit]").click()
            page.locator('[data-nav="members"]').click()
            panel=page.locator('[data-module="members"]')
            expect(panel).to_be_visible()
            expect(panel.locator("#banner")).to_be_visible()
            expect(panel.get_by_role("columnheader",name="有效期口径（示例）")).to_be_visible()
            expect(panel.get_by_role("row").filter(has_text="示例·新客立减")).to_contain_text("领取后 7 天")
            expect(panel.get_by_role("row").filter(has_text="示例·周三粉丝日")).to_contain_text("草稿 · 未发放")
            expect(panel.get_by_text("上线前待确认的经营规则")).to_be_visible()
            expect(panel.get_by_role("button",name="新建活动（原型）")).to_be_disabled()
            expect(panel.get_by_role("button",name="发放优惠券（原型）")).to_be_disabled()
            assert not [u for m,u in requests if m not in ["GET","HEAD"] and not u.endswith("/api/auth/hq/login")]
            assert not [u for m,u in requests if "/api/" in u and ("member" in u or "coupon" in u)]
            assert not errors,errors
            panel.get_by_role("columnheader",name="有效期口径（示例）").evaluate("el=>window.scrollTo(0,el.getBoundingClientRect().top+window.scrollY-150)")
            page.screenshot(path=a.screenshot,animations="disabled")
            browser.close()
            print("PASS HQ: real local demo login; owner-rule draft and valid-period examples, prototype actions disabled; original banner remains; no business write/member/coupon requests")
    finally:
        server.terminate()
        server.wait(timeout=8)
