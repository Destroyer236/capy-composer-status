#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把状态条注入 Capy 桌面端（Electron）的渲染层。

数据不来自任何外部 API：状态条读的是客户端自己的 store worker（就是显示「9.1M tokens」的那条数据链路）。

做法（参考 ByteRax/zcode-token-usage-statusbar 的注入思路）：
  1. assets/capy-statusbar.js       —— 页面里跑的状态条（body 级 fixed 元素，跟随输入框矩形）；
  2. assets/capy-store-tap.js       —— 原 store.worker-*.js 前面拼上 worker-tap.js 的副本；
  3. statusbar.js 在页面脚本之前改写 Worker/SharedWorker 的 URL，让客户端加载上面那份副本；
  4. 抓到的会话事件经 BroadcastChannel 回到页面，状态条据此统计；
  5. _shell.html 的 <head> 里插入一条 <script src="/assets/capy-statusbar.js?v=...">。

用法：
  python install.py             # 安装/更新（自动探测安装目录）
  python install.py --remove    # 卸载
  python install.py --dry-run   # 只打印将要做的事
  python install.py --root D:\\Apps\\Capy

改完必须**完全退出** Capy（托盘/菜单退出，关窗口不算）再打开。
"""
import argparse
import hashlib
import os
import re
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
PAGE_SCRIPT = "capy-statusbar.js"
TAP_SCRIPT = "capy-store-tap.js"
BACKUP_SUFFIX = ".capy-statusbar.bak"
TAG_RE = re.compile(r'<script[^>]*capy-statusbar\.js[^>]*></script>')


def build_tag(source: Path) -> str:
    digest = hashlib.sha256(source.read_bytes()).hexdigest()[:8]
    return '<script src="/assets/%s?v=%s"></script>' % (PAGE_SCRIPT, digest)


def candidate_roots():
    roots = []
    env = os.environ.get("CAPY_ROOT")
    if env:
        roots.append(Path(env))
    if sys.platform == "win32":
        for base in (os.environ.get("LOCALAPPDATA"), os.environ.get("PROGRAMFILES"), os.environ.get("PROGRAMFILES(X86)")):
            if base:
                roots.append(Path(base) / "Programs" / "Capy")
                roots.append(Path(base) / "Capy")
    elif sys.platform == "darwin":
        roots.append(Path("/Applications/Capy.app"))
        roots.append(Path.home() / "Applications" / "Capy.app")
    else:
        roots.extend([Path("/opt/Capy"), Path("/usr/lib/capy"), Path("/usr/share/capy")])
    return roots


def renderer_dirs(root: Path):
    if sys.platform == "darwin" and root.suffix == ".app":
        return [root / "Contents" / "Resources" / "renderer"]
    return [root / "resources" / "renderer"]


def find_renderer(explicit_root):
    roots = [Path(explicit_root)] if explicit_root else candidate_roots()
    tried = []
    for root in roots:
        for renderer in renderer_dirs(root):
            tried.append(str(renderer))
            if (renderer / "_shell.html").is_file() and (renderer / "assets").is_dir():
                return renderer, tried
    return None, tried


def find_worker(assets: Path):
    workers = sorted(assets.glob("store.worker-*.js"), key=lambda p: p.stat().st_size, reverse=True)
    return workers[0] if workers else None


def write_tap(assets: Path, worker: Path) -> Path:
    tap = assets / TAP_SCRIPT
    snippet = (HERE / "worker-tap.js").read_text(encoding="utf-8")
    original = worker.read_text(encoding="utf-8")
    tap.write_text(snippet + "\n;\n" + original, encoding="utf-8")
    return tap


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", default=None, help="Capy 安装根目录")
    parser.add_argument("--remove", action="store_true", help="卸载注入")
    parser.add_argument("--dry-run", action="store_true", help="只打印动作")
    args = parser.parse_args()

    renderer, tried = find_renderer(args.root)
    if renderer is None:
        print("找不到 Capy 渲染目录，试过：")
        for path in tried:
            print("  -", path)
        print("用 --root 指定安装根目录（例如 D:\\Apps\\Capy 或 /Applications/Capy.app）。")
        return 1

    shell = renderer / "_shell.html"
    backup = renderer / ("_shell.html" + BACKUP_SUFFIX)
    assets = renderer / "assets"
    page_asset = assets / PAGE_SCRIPT
    tap_asset = assets / TAP_SCRIPT
    worker = find_worker(assets)

    print("Capy 渲染目录:", renderer)

    html = shell.read_text(encoding="utf-8")

    if args.remove:
        if args.dry_run:
            print("[dry-run] 移除注入行与", page_asset, tap_asset)
            return 0
        if "capy-statusbar.js" in html:
            shell.write_text(TAG_RE.sub("", html), encoding="utf-8")
            print("已从 _shell.html 移除注入行")
        else:
            print("_shell.html 里没有注入行，跳过")
        for path in (page_asset, tap_asset):
            if path.exists():
                path.unlink()
                print("已删除", path)
        print("完成。完全退出并重开 Capy 后生效。备份仍在:", backup)
        return 0

    if not (HERE / "statusbar.js").is_file() or not (HERE / "worker-tap.js").is_file():
        print("缺少 statusbar.js 或 worker-tap.js")
        return 1
    if worker is None:
        print("在", assets, "里找不到 store.worker-*.js —— Capy 版本可能变了，先别装。")
        return 1

    tag = build_tag(HERE / "statusbar.js")

    if args.dry_run:
        print("[dry-run] 复制 statusbar.js ->", page_asset)
        print("[dry-run] 生成", tap_asset, "（worker-tap.js + ", worker.name, "）")
        print("[dry-run] 在 _shell.html 的 <head> 里插入:", tag)
        return 0

    if not backup.exists():
        shutil.copy2(shell, backup)
        print("已备份 _shell.html ->", backup.name)

    shutil.copy2(HERE / "statusbar.js", page_asset)
    print("已写入", page_asset)

    write_tap(assets, worker)
    print("已生成", tap_asset, "（基于", worker.name, "）")

    new_html = TAG_RE.sub("", html)
    head = new_html.find("<head>")
    if head < 0:
        print("_shell.html 里找不到 <head>，注入失败")
        return 1
    insert_at = head + len("<head>")
    new_html = new_html[:insert_at] + tag + new_html[insert_at:]
    shell.write_text(new_html, encoding="utf-8")
    print("已注入 _shell.html:", tag)

    check = shell.read_text(encoding="utf-8")
    if tag not in check:
        print("校验失败：注入行不在文件里")
        return 1

    print("")
    print("完成。请**完全退出** Capy（从托盘或菜单退出，关窗口不算）后重新打开。")
    print("卸载：python install.py --remove")
    return 0


if __name__ == "__main__":
    sys.exit(main())
