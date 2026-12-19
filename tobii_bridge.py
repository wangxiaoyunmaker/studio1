#!/usr/bin/env python3
"""把 Tobii 眼动仪的注视点转发给注视荧光笔（未在真机上测试，接入前请先试一下）。

需要：pip install tobii-research   （Tobii Pro SDK，支持 Pro 系列；部分消费级设备不支持）
用法：先运行 python server.py，再运行 python tobii_bridge.py，然后在网页设置里把注视来源选为"外接眼动仪"。

其他眼动仪也一样：只要每个采样往 UDP 127.0.0.1:8765 发一行 JSON 即可，三种格式任选：
  {"nx": 0.42, "ny": 0.31}                 屏幕归一化坐标（0-1，左上角为原点）
  {"x": 812, "y": 540}                     屏幕像素坐标
  {"x": 300, "y": 220, "space": "client"}  网页内坐标（CSS 像素）
网页会把屏幕坐标近似换算成网页坐标；浏览器最好全屏（F11），换算最准。
"""
import json
import socket
import sys
import time

try:
    import tobii_research as tr
except ImportError:
    sys.exit("没有找到 tobii_research，请先运行：pip install tobii-research")

ADDR = ("127.0.0.1", 8765)
sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)


def on_gaze(g):
    pts = []
    for eye in ("left", "right"):
        if g.get(f"{eye}_gaze_point_validity"):
            pts.append(g[f"{eye}_gaze_point_on_display_area"])
    if not pts:
        return
    nx = sum(p[0] for p in pts) / len(pts)
    ny = sum(p[1] for p in pts) / len(pts)
    sock.sendto(json.dumps({"nx": nx, "ny": ny}).encode(), ADDR)


trackers = tr.find_all_eyetrackers()
if not trackers:
    sys.exit("没有找到眼动仪。请检查连接，并先用 Tobii Pro Eye Tracker Manager 完成校准。")
et = trackers[0]
print(f"已连接：{et.model}（{et.serial_number}），转发到 UDP {ADDR[0]}:{ADDR[1]}，Ctrl+C 退出")
et.subscribe_to(tr.EYETRACKER_GAZE_DATA, on_gaze, as_dictionary=True)
try:
    while True:
        time.sleep(1)
except KeyboardInterrupt:
    et.unsubscribe_from(tr.EYETRACKER_GAZE_DATA, on_gaze)
