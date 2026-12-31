from pathlib import Path
from playwright.sync_api import sync_playwright
p=(Path(__file__).resolve().parent.parent / 'client-A' / 'index.html').resolve()
with sync_playwright() as pw:
    b=pw.chromium.launch(channel="msedge", headless=True, args=["--allow-file-access-from-files","--disable-gpu"])
    pg=b.new_page(viewport={"width":412,"height":915}, device_scale_factor=2, is_mobile=True, has_touch=True)
    errs=[]; pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.on("dialog", lambda d: d.accept())
    pg.goto(p.as_uri()); pg.wait_for_timeout(700)
    pg.click("#segLocal"); pg.wait_for_timeout(500)
    # new folder
    pg.click("#fab"); pg.click("#fabFolder"); pg.wait_for_timeout(300)
    pg.fill("#inputValue","测试文件夹"); pg.click("#inputOk"); pg.wait_for_timeout(700)
    names1=pg.evaluate("async()=>(await WH.DB.list('root')).map(n=>n.name)")
    # rename
    row=pg.locator(".row", has_text="测试文件夹").first
    row.locator(".row-btn.more").click(); pg.wait_for_timeout(300)
    pg.locator("#actionList .action-item", has_text="重命名").click(); pg.wait_for_timeout(300)
    pg.fill("#inputValue","改名文件夹"); pg.click("#inputOk"); pg.wait_for_timeout(700)
    names2=pg.evaluate("async()=>(await WH.DB.list('root')).map(n=>n.name)")
    # delete
    row=pg.locator(".row", has_text="改名文件夹").first
    row.locator(".row-btn.more").click(); pg.wait_for_timeout(300)
    pg.locator("#actionList .action-item", has_text="删除").click(); pg.wait_for_timeout(800)
    names3=pg.evaluate("async()=>(await WH.DB.list('root')).map(n=>n.name)")
    print("after create",names1)
    print("after rename",names2)
    print("after delete",names3)
    print("errors",errs)
    print("RESULT", "PASS" if "测试文件夹" in names1 and "改名文件夹" in names2 and "改名文件夹" not in names3 and not errs else "FAIL")
    b.close()
