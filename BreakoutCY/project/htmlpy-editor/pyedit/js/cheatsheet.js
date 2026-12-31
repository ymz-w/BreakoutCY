/* cheatsheet.js —— 中文速查数据（沿用 old 版，按 Skulpt 的实际情况改写提示） */
(function (global) {
  'use strict';

  var CN_CHEATSHEET = [
    { group: '内置函数', items: [
      { name: 'print', sig: 'print(*objects, sep=" ", end="\\n")', desc: '打印输出。' },
      { name: 'input', sig: 'input(prompt="")', desc: '读取一行输入（会弹出浏览器输入框）。' },
      { name: 'len', sig: 'len(s)', desc: '返回长度（字符串、列表、字典等）。' },
      { name: 'range', sig: 'range(stop) / range(start, stop[, step])', desc: '生成整数序列。' },
      { name: 'int', sig: 'int(x, base=10)', desc: '转整数。' },
      { name: 'float', sig: 'float(x)', desc: '转浮点数。' },
      { name: 'str', sig: 'str(x)', desc: '转字符串。' },
      { name: 'bool', sig: 'bool(x)', desc: '转布尔值。' },
      { name: 'list', sig: 'list(iterable)', desc: '创建列表。' },
      { name: 'tuple', sig: 'tuple(iterable)', desc: '创建元组。' },
      { name: 'dict', sig: 'dict(**kwargs)', desc: '创建字典。' },
      { name: 'set', sig: 'set(iterable)', desc: '创建集合。' },
      { name: 'type', sig: 'type(obj)', desc: '返回对象类型。' },
      { name: 'isinstance', sig: 'isinstance(obj, classinfo)', desc: '判断对象是否为某类型。' },
      { name: 'enumerate', sig: 'enumerate(iterable, start=0)', desc: '索引 + 值遍历。' },
      { name: 'zip', sig: 'zip(*iterables)', desc: '并行遍历多个序列。' },
      { name: 'map', sig: 'map(func, iterable)', desc: '对每个元素应用函数。' },
      { name: 'filter', sig: 'filter(func, iterable)', desc: '筛选元素。' },
      { name: 'sorted', sig: 'sorted(iterable, key=None, reverse=False)', desc: '排序（返回新列表）。' },
      { name: 'sum', sig: 'sum(iterable, start=0)', desc: '求和。' },
      { name: 'min / max', sig: 'min(iterable) / max(iterable)', desc: '最小 / 最大值。' },
      { name: 'abs', sig: 'abs(x)', desc: '绝对值。' },
      { name: 'round', sig: 'round(number, ndigits=None)', desc: '四舍五入。' },
      { name: 'pow', sig: 'pow(base, exp)', desc: '幂运算。' },
      { name: 'divmod', sig: 'divmod(a, b)', desc: '返回 (商, 余数)。' },
      { name: 'any / all', sig: 'any(iterable) / all(iterable)', desc: '任一真 / 全部真。' },
      { name: 'open', sig: 'open(file, mode="r", encoding="utf-8")', desc: '打开文件；项目文件在 /project 下。' },
      { name: 'help', sig: 'help(obj)', desc: '查看帮助。' },
      { name: 'dir', sig: 'dir(obj)', desc: '列出属性和方法名。' },
      { name: 'repr', sig: 'repr(obj)', desc: '对象的字符串表示。' },
      { name: 'format', sig: 'format(value, spec)', desc: '格式化字符串。' },
    ]},
    { group: '字符串 str', items: [
      { name: 's.upper() / s.lower()', sig: 's.upper() / s.lower()', desc: '全大写 / 全小写。' },
      { name: 's.strip()', sig: 's.strip([chars])', desc: '去两端空白。' },
      { name: 's.split()', sig: 's.split(sep=None, maxsplit=-1)', desc: '按分隔符拆分。' },
      { name: 'sep.join()', sig: 'sep.join(iterable)', desc: '拼接字符串序列。' },
      { name: 's.replace()', sig: 's.replace(old, new[, count])', desc: '替换子串。' },
      { name: 's.find()', sig: 's.find(sub[, start[, end]])', desc: '子串位置，找不到 -1。' },
      { name: 's.startswith / endswith', sig: 's.startswith(prefix) / s.endswith(suffix)', desc: '前缀 / 后缀判断。' },
      { name: 's.count()', sig: 's.count(sub)', desc: '统计子串出现次数。' },
      { name: 's.isdigit() / isalpha()', sig: 's.isdigit() / s.isalpha()', desc: '是否全是数字 / 字母。' },
      { name: 'f-string', sig: 'f"{name} 今年 {age} 岁"', desc: '现代字符串格式化。' },
    ]},
    { group: '列表 list', items: [
      { name: 'lst.append(x) / extend(it)', sig: 'lst.append(x) / lst.extend(iterable)', desc: '末尾追加一个 / 多个。' },
      { name: 'lst.insert(i, x)', sig: 'lst.insert(i, x)', desc: '在位置 i 插入。' },
      { name: 'lst.remove(x) / pop([i])', sig: 'lst.remove(x) / lst.pop([i])', desc: '删除元素 / 弹出。' },
      { name: 'lst.sort() / reverse()', sig: 'lst.sort(key=None, reverse=False) / lst.reverse()', desc: '原地排序 / 反转。' },
      { name: '列表推导', sig: '[x * 2 for x in range(5) if x % 2 == 0]', desc: '一行生成列表。' },
    ]},
    { group: '字典 dict', items: [
      { name: 'd.get(k, default)', sig: 'd.get(key, default=None)', desc: '获取值，键不存在返回默认。' },
      { name: 'd.keys() / values() / items()', sig: 'd.keys() / d.values() / d.items()', desc: '键 / 值 / 键值对。' },
      { name: 'd.update(o) / pop(k)', sig: 'd.update(other) / d.pop(key[, default])', desc: '更新 / 删除。' },
    ]},
    { group: 'math 数学', items: [
      { name: 'math.sqrt(x)', sig: 'math.sqrt(x)', desc: '平方根。' },
      { name: 'math.pi / math.e', sig: 'math.pi / math.e', desc: 'π ≈ 3.14159 / e ≈ 2.71828。' },
      { name: 'math.sin/cos/tan(x)', sig: 'math.sin(x) / math.cos(x) / math.tan(x)', desc: '三角（弧度）。' },
      { name: 'math.log(x, b) / exp(x)', sig: 'math.log(x[, base]) / math.exp(x)', desc: '对数 / e^x。' },
      { name: 'math.ceil / floor(x)', sig: 'math.ceil(x) / math.floor(x)', desc: '向上 / 向下取整。' },
      { name: 'math.factorial(n) / gcd(a, b)', sig: 'math.factorial(n) / math.gcd(a, b)', desc: '阶乘 / 最大公约数。' },
    ]},
    { group: 'random 随机', items: [
      { name: 'random.random()', sig: 'random.random()', desc: '[0.0, 1.0) 随机浮点数。' },
      { name: 'random.randint(a, b)', sig: 'random.randint(a, b)', desc: '[a, b] 随机整数。' },
      { name: 'random.choice(seq) / sample', sig: 'random.choice(seq) / random.sample(seq, k)', desc: '随机选一个 / 多个。' },
      { name: 'random.shuffle(lst)', sig: 'random.shuffle(lst)', desc: '原地打乱。' },
      { name: 'random.seed(a)', sig: 'random.seed(a)', desc: '设置种子。' },
    ]},
    { group: 'json / 文件', items: [
      { name: 'json.dumps() / loads()', sig: 'json.dumps(obj, ensure_ascii=False) / json.loads(s)', desc: '对象 ↔ JSON 字符串。' },
      { name: '读文件', sig: 'open("data.txt", encoding="utf-8").read()', desc: '相对路径以项目根目录为当前目录。' },
      { name: '写文件', sig: 'open("out.txt", "w", encoding="utf-8").write(s)', desc: '写到虚拟文件系统，不自动回存。' },
    ]},
    { group: 'time 时间', items: [
      { name: 'time.time()', sig: 'time.time()', desc: '当前时间戳。' },
      { name: 'time.sleep(s)', sig: 'time.sleep(secs)', desc: '暂停若干秒。' },
    ]},
    { group: '常用格式', items: [
      { name: '数字格式化', sig: 'f"{x:.2f}"', desc: '保留 2 位小数。' },
      { name: '千分位', sig: 'f"{x:,}"', desc: '如 1234567 → "1,234,567"。' },
      { name: '百分比', sig: 'f"{x:.1%}"', desc: '如 0.1234 → "12.3%"。' },
      { name: '补零', sig: 'f"{x:05d}"', desc: '如 42 → "00042"。' },
    ]},
    { group: '多文件项目', items: [
      { name: '导入同项目模块', sig: 'from tools import shout', desc: '项目里的 tools.py 与本文件同目录，直接 import 即可。' },
      { name: '入口文件', sig: 'main.py', desc: '侧栏里可把任意 .py 设为「入口」；点「运行入口」跑它。' },
      { name: '包目录', sig: 'pkg/__init__.py + pkg/mod.py', desc: '子文件夹按包规则 import；记得建 __init__.py。' },
      { name: '运行环境', sig: '内存中的项目快照', desc: '每次运行都重新读取项目文件，改完立即生效；运行时新建的文件不会回存。' },
    ]},
    { group: '注意：Skulpt 限制', items: [
      { name: '标准库不完整', sig: 'math / random / re / collections / datetime …', desc: 'json、os、functools、glob 在 Skulpt 里是占位模块（会抛 NotImplementedError）；numpy、pandas、requests 等第三方库没有。' },
      { name: 'Python 3 子集', sig: '不支持 match / :=', desc: 'class、装饰器、生成器、f-string、推导式、异常处理都支持；match 语句、海象运算符等新语法不支持。' },
      { name: '单次运行 30 秒', sig: 'while True: ...', desc: '死循环会被 execLimit 中断，输出「执行超时」；点终端「重置」再改代码。' },
      { name: '运行时加载很快', sig: '约 1 秒', desc: 'Skulpt 是纯 JavaScript（约 1MB），不联网、不需要 wasm。' },
    ]},
  ];

  global.CN_CHEATSHEET = CN_CHEATSHEET;
  if (typeof module === 'object' && module.exports) module.exports = CN_CHEATSHEET;
})(typeof self !== 'undefined' ? self : this);
