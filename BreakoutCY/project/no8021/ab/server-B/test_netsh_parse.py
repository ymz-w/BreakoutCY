# -*- coding: utf-8 -*-
"""
test_netsh_parse.py —— 测试 netsh 输出的解析逻辑

为什么需要：netsh ipsec 的写操作要管理员权限，开发时未必能跑，
但「读回当前哪些 IP 被拦」这段解析是可以离线验证的。

★ 本测试**直接调用 ipsec 里的真实函数**，不复制一份解析逻辑 ——
  复制出来的测试只能证明「我抄得对」，证明不了「线上代码对」。

★ 样例必须是**真机真实输出**（2026-12-13 在中文 Win10 上抓的）：
  真实标签是「源 IP 地址」「筛选器列表名称」，英文是
  "Source IP Address" / "FilterList Name"。
  旧版本只认 SrcAddr / 源地址，测试全绿但真机永远读到空列表。
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ipsec

PASS, FAIL = [], []


def check(name, ok, detail=""):
    (PASS if ok else FAIL).append(name)
    print("  [%s] %s%s" % ("PASS" if ok else "FAIL", name,
                           ("  —— " + detail) if detail else ""))


# 真机英文输出（Windows 的 netsh ipsec static show filterlist level=verbose）
SAMPLE_EN = """
FilterList Name: Block_A_8021_192.168.40.11
Description  :
Store        : Local Store
Last Modified: 2026-12-13 19:49:50
GUID         : {3762696E-6B2D-44FE-833E-EBEC887019E4}
Number of Filters: 2
Filters:
---------
Description: A-192.168.40.11
Mirrored : Yes
Source IP Address: 192.168.40.11
Source Mask: 255.255.255.255
Source DNS Name: <A Specific IP Address>
Destination IP Address: <My IP Address>
Destination DNS Name: <My IP Address>
Protocol : TCP
Source Port: Any
Destination Port: 8021

Description: A-192.168.40.12
Mirrored : Yes
Source IP Address: 192.168.40.12
Destination IP Address: <My IP Address>
Destination Port: 8021
"""

# 真机中文输出（本机 2026-12-13 实测）
SAMPLE_CN = """
筛选器列表名称         : Block_A_8021_192.168.40.11
描述                   : 无
存储                   : 本地存储 <IFLYTEK>
上次修改时间           : 2026/12/13 19:49:50
GUID                   : {3762696E-6B2D-44FE-833E-EBEC887019E4}
筛选器数目             : 1
筛选器
---------
描述                   : A-192.168.40.11
已镜像                 : 是
源 IP 地址             : 192.168.40.11
源掩码                 : 255.255.255.255
源 DNS 名称            : <A Specific IP Address>
目标 IP 地址           : <我的 IP 地址>
目标 DNS 名称          : <我的 IP 地址>
协议                   : TCP
源端口                 : 任何
目标端口               : 8021
"""

# 旧版解析器认的写法：中文「源地址」+ 全角冒号（保持向后兼容）
SAMPLE_CN_OLD = """
    筛选器:
    1)  筛选器描述: A-192.168.40.77
        源地址：192.168.40.77
        目标地址：我
"""

# show filterlist all：两个列表，外加一个不属于本服务的列表
SAMPLE_ALL = SAMPLE_CN + """
筛选器列表名称         : Block_A_8021_192.168.40.12
筛选器数目             : 1
筛选器
---------
源 IP 地址             : 192.168.40.12

筛选器列表名称         : Someone_Else_List
筛选器数目             : 1
筛选器
---------
源 IP 地址             : 10.1.2.3
"""

SAMPLE_EMPTY = "ERR IPsec[05073] : 不能打开策略存储"
SAMPLE_NO_FILTER = "ERR IPsec[05022] : 在 FilterList 中没有名为 'Block_A_8021' 的筛选器"
SAMPLE_SYNTAX = """
一个或多个重要的参数没有输入。
请验证需要的参数，然后再次输入。
此命令提供的语法不正确。请查看帮助以获取正确的语法信息。
"""


def main() -> int:
    print("=" * 66)
    print("netsh 输出解析测试（直接调用 ipsec 真实函数）")
    print("=" * 66)

    print("\n[1] 英文输出解析（Source IP Address）")
    ips = ipsec.parse_src_ips(SAMPLE_EN)
    check("解析出 2 个被拦 IP", len(ips) == 2, "实际=%s" % ips)
    check("包含 .11", "192.168.40.11" in ips)
    check("包含 .12", "192.168.40.12" in ips)
    check("不会把 Destination/My IP 误当成源地址",
          "My" not in ips, "实际=%s" % ips)
    check("不会把掩码 255.x 当成源地址",
          not any(v.startswith("255.") for v in ips), "实际=%s" % ips)
    check("不会把端口 8021 误当成 IP", "8021" not in ips)

    print("\n[2] 中文真机输出解析（源 IP 地址）")
    ips_cn = ipsec.parse_src_ips(SAMPLE_CN)
    check("中文真机输出也能解析出 IP", ips_cn == ["192.168.40.11"],
          "实际=%s" % ips_cn)

    print("\n[3] 旧写法仍兼容（源地址 + 全角冒号）")
    ips_old = ipsec.parse_src_ips(SAMPLE_CN_OLD)
    check("旧写法也能解析", ips_old == ["192.168.40.77"], "实际=%s" % ips_old)

    print("\n[4] 空 / 报错输出")
    check("策略存储打不开时返回空列表而非崩溃",
          ipsec.parse_src_ips(SAMPLE_EMPTY) == [])
    check("「没有筛选器」(05022) 返回空列表",
          ipsec.parse_src_ips(SAMPLE_NO_FILTER) == [])
    check("空字符串返回空列表", ipsec.parse_src_ips("") == [])

    print("\n[5] 计数逻辑")
    check("英文输出里 .11 计 1 条",
          ipsec._count_filters_for(SAMPLE_EN, "192.168.40.11") == 1)
    check("英文输出里 .12 计 1 条",
          ipsec._count_filters_for(SAMPLE_EN, "192.168.40.12") == 1)
    check("不存在的 IP 计 0 条",
          ipsec._count_filters_for(SAMPLE_EN, "192.168.40.99") == 0)
    check("中文真机输出里 .11 计 1 条",
          ipsec._count_filters_for(SAMPLE_CN, "192.168.40.11") == 1)

    print("\n[6] 按 filterlist 分组解析（每 IP 一个列表要用）")
    lists = ipsec.parse_filterlists(SAMPLE_ALL)
    check("解析出 3 个筛选器列表", len(lists) == 3, "实际=%s" % list(lists))
    check("列表名与 IP 对应",
          lists.get("Block_A_8021_192.168.40.11") == ["192.168.40.11"],
          "实际=%s" % lists.get("Block_A_8021_192.168.40.11"))
    check("第二个列表也能解析",
          lists.get("Block_A_8021_192.168.40.12") == ["192.168.40.12"],
          "实际=%s" % lists.get("Block_A_8021_192.168.40.12"))
    check("别的程序的列表不会被误认",
          lists.get("Someone_Else_List") == ["10.1.2.3"])
    check("只挑本服务的列表名",
          ipsec._is_our_filterlist("Block_A_8021_192.168.40.11")
          and ipsec._is_our_filterlist("Block_A_8021")
          and not ipsec._is_our_filterlist("Someone_Else_List"))

    print("\n[7] 命名规则（按 IP 可识别）")
    check("列表名带 IP",
          ipsec.filterlist_name("192.168.40.11")
          == "Block_A_8021_192.168.40.11",
          ipsec.filterlist_name("192.168.40.11"))
    check("规则名 = 列表名 + _Rule",
          ipsec.rule_name("192.168.40.11")
          == "Block_A_8021_192.168.40.11_Rule",
          ipsec.rule_name("192.168.40.11"))

    print("\n[8] 「已存在」错误识别（05010）")
    exists_cn = "ERR IPsec[05010] : 名为 'Block_A_8021' 的 FilterList 已经存在"
    check("中文「已经存在」被识别", ipsec._is_already_exists(exists_cn))
    exists_rule = ("ERR IPsec[05020] : 名为 "
                   "'Block_A_8021_192.168.40.11_Rule' 的规则已经在策略 "
                   "'Block_A_8021_Policy' 中存在")
    check("「规则已经在策略…中存在」(05020) 被识别",
          ipsec._is_already_exists(exists_rule), exists_rule)
    check("英文 already exists 被识别",
          ipsec._is_already_exists("Object already exists"))
    check("05022「没有筛选器」不被误认为「已存在」",
          not ipsec._is_already_exists(SAMPLE_NO_FILTER))

    print("\n[9] 错误 / 权限识别（netsh 业务错误退出码也是 0）")
    check("05022 被当成错误", ipsec._looks_like_error(SAMPLE_NO_FILTER))
    check("语法错误被当成错误", ipsec._looks_like_error(SAMPLE_SYNTAX))
    check("正常输出不被当成错误", not ipsec._looks_like_error(SAMPLE_CN.strip()))
    check("「不能打开策略存储」被识别为权限问题",
          ipsec._is_permission_denied(SAMPLE_EMPTY))
    check("「在策略存储中没有…」只是对象不存在，不是权限问题",
          not ipsec._is_permission_denied(
              "ERR IPsec[05075] : 在策略存储中没有筛选器列表"))

    print("\n[10] 排序")
    check("IP 按数值序排列（不是字典序）",
          ipsec._ip_sort_key("192.168.40.9") < ipsec._ip_sort_key("192.168.40.11"))
    mixed = "  Source IP Address:  192.168.40.11\n  Source IP Address:  192.168.40.9\n"
    check("解析结果保持出现顺序（去重排序由调用方负责）",
          ipsec.parse_src_ips(mixed) == ["192.168.40.11", "192.168.40.9"],
          "实际=%s" % ipsec.parse_src_ips(mixed))

    print("\n" + "=" * 66)
    print("通过 %d 项，失败 %d 项" % (len(PASS), len(FAIL)))
    for f in FAIL:
        print("  失败：%s" % f)
    print("=" * 66)
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
