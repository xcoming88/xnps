# -*- coding: utf-8 -*-
"""
@file: scrape_stock.py
@description: 智能股票逐笔交易明细数据抓取与本地自主前复权因子刷新工具。
              1. 命令行形式手动调用，支持多个股票代码及灵活高容错的时间区间参数。
              2. 通过通达信二进制 TCP 协议获取原始逐笔成交明细无损入库。
              3. 完全弃用外部 HTTP 爬虫接口，纯粹通过通达信原生的日K线和除权除息事件，
                 在本地高能计算前复权因子，100% 规避网络连通性阻碍，极致稳定。
              4. 新增将底层除权除息（XD/XR）数据持久化保存至 xdxr_info 表，以供因子重构与复核校验。
"""

import sys
import os
import json
import calendar
import pandas as pd
from datetime import datetime, timedelta
from sqlalchemy import create_engine, text
from pytdx.hq import TdxHq_API

# 备用通达信行情服务器列表
TDX_SERVERS = [
    ('119.147.212.81', 7709),
    ('180.153.18.170', 7709),
    ('115.238.18.120', 7709)
]

def load_config():
    """
    加载 app/config.json 配置文件。
    
    参数:
    无
    
    返回值:
    dict: 配置 JSON 字典对象。
    
    说明:
    读取与当前文件同目录下的 config.json 配置文件并返回配置字典。
    """
    config_path = os.path.join(os.path.dirname(__file__), 'config.json')
    with open(config_path, 'r', encoding='utf-8') as f:
        return json.load(f)

def create_db_engine(db_conf):
    """
    根据数据库配置字典创建 SQLAlchemy 数据库引擎。
    
    参数:
    db_conf (dict): 数据库连接参数字典（包括 server, port, user, password, dbname）。
    
    返回值:
    Engine: SQLAlchemy 引擎实例。
    
    说明:
    1. 严格遵守无冗余猜测原则，使用 config 包含的键值。
    2. 对 IPv6 地址的 server 进行特殊处理：如果 server 中含有 ':' 且未包裹，则在 URL 中自动使用 '[]' 包裹，以规避连接报错。
    """
    host = db_conf['server']
    if ':' in host and not host.startswith('['):
        host = f"[{host}]"
    
    connection_url = f"postgresql://{db_conf['user']}:{db_conf['password']}@{host}:{db_conf['port']}/{db_conf['dbname']}"
    return create_engine(connection_url)

def parse_date_range(date_range_str):
    """
    解析高容错的日期范围参数。
    
    参数:
    date_range_str (str): 命令行传入的日期区间字符串。支持以下格式：
                          - '2601'        (2026年1月整月)
                          - '260101'      (2026年1月1日一天)
                          - '2601-2602'   (2026年1月1日至2月最后一天，含)
                          - '2601-260210' (2026年1月1日至2月10日，含)
    
    返回值:
    tuple: (start_date_str, end_date_str) 元组，日期格式为标准化服务器时间 'YYYY-MM-DD'。
    
    说明:
    1. 将 2 位年份（如 '26'）统一补全为 4 位（'2026'）。
    2. 使用 calendar 库自动获取指定月份的最大天数，防止因平闰月判定出错。
    """
    date_range_str = date_range_str.strip()
    
    def parse_single_part(part, is_end=False):
        """解析单边日期段"""
        # 补全 2 位简写年份为 4 位
        year = int("20" + part[0:2])
        month = int(part[2:4])
        if len(part) == 4:
            if is_end:
                # 获取该月的最大天数作为截止日
                _, last_day = calendar.monthrange(year, month)
                day = last_day
            else:
                day = 1
        elif len(part) == 6:
            day = int(part[4:6])
        else:
            raise ValueError(f"无法识别的日期分段格式: {part}")
        return f"{year:04d}-{month:02d}-{day:02d}"

    if '-' in date_range_str:
        parts = date_range_str.split('-')
        if len(parts) != 2:
            raise ValueError(f"无效的日期范围格式 ( '-' 数量不正确): {date_range_str}")
        start_date = parse_single_part(parts[0].strip(), is_end=False)
        end_date = parse_single_part(parts[1].strip(), is_end=True)
    else:
        start_date = parse_single_part(date_range_str, is_end=False)
        end_date = parse_single_part(date_range_str, is_end=True)
        
    return start_date, end_date

def get_stock_name_from_tdx(api, code):
    """
    通过通达信原生的 get_security_list 接口实时获取指定代码的股票中文简称。
    
    参数:
    api (TdxHq_API): 已连接的通达信行情 API 实例。
    code (str): 股票代码（例如 '300144'）。
    
    返回值:
    str: 股票中文名称，若检索失败则默认返回 '未知股票'。
    
    说明:
    1. 区分沪深市场，逐页拉取通达信股票列表。
    2. 找到对应股票代码后立即返回其股票中文简称，实现 100% 纯净行情源检索，完全脱离外部 HTTP 接口依赖。
    """
    market = 1 if code.startswith('6') else 0
    for start in range(0, 10000, 1000):
        try:
            stocks = api.get_security_list(market, start)
            if not stocks:
                break
            for s in stocks:
                if s['code'] == code:
                    return s['name']
        except Exception:
            break
    return "未知股票"

def ensure_api_connect(api):
    """
    连接通达信行情服务器。
    
    参数:
    api (TdxHq_API): 通达信行情 API 实例。
    
    返回值:
    bool: 连接成功返回 True，失败返回 False.
    
    说明:
    尝试轮询服务器列表，一旦建立成功连接即退出轮询。
    """
    try:
        if api.get_security_count(0) > 0:
            return True
    except Exception:
        pass
    for host, port in TDX_SERVERS:
        try:
            if api.connect(host, port):
                return True
        except Exception:
            pass
    return False

def fetch_historical_ticks(api, code, date_str):
    """
    获取指定股票在特定日期整天的历史成交明细数据。
    
    参数:
    api (TdxHq_API): 连接正常的通达信行情接口实例。
    code (str): 股票代码（如 '000001'）。
    date_str (str): 交易日期（格式为 'YYYY-MM-DD'）。
    
    返回值:
    list: 原始成交明细字典列表。
    
    说明:
    1. 根据股票代码前缀判断市场（6开头为上海市场 market=1，其余为深圳市场 market=0）。
    2. 将日期转换为整型（如 20260520）。
    3. 支持分页循环获取，避免单次拉取超过限制。单日上限安全限制为 100,000 笔。
    """
    market = 1 if code.startswith('6') else 0
    date_int = int(date_str.replace('-', ''))
    all_data = []
    offset = 0
    
    while True:
        try:
            data = api.get_history_transaction_data(market, code, offset, 2000, date_int)
            if not data:
                break
            all_data.extend(data)
            if len(data) < 2000:
                break
            offset += len(data)
            if offset > 100000:  # 保护性阈值
                break
        except Exception as e:
            print(f"    [FETCH EXCEPTION] {code} 于 {date_str} 分页拉取失败 (Offset: {offset}): {e}")
            break
            
    return all_data

def sync_stock_adj_factors(engine, code, name, start_date_str, end_date_str):
    """
    同步并刷新指定股票在历史区间内的前复权因子，并持久化保存底层除权除息记录。
    
    参数:
    engine (Engine): SQLAlchemy 数据库引擎。
    code (str): 股票代码（例如 '300144'）。
    name (str): 股票名称。
    start_date_str (str): 开始日期（'YYYY-MM-DD'）。
    end_date_str (str): 结束日期（'YYYY-MM-DD'）。
    
    返回值:
    int: 成功刷新入库的前复权因子记录行数。
    
    说明:
    1. 内部独立实例化局部 TdxHq_API 行情连接，彻底脱离对 HTTP 等外部网页爬虫接口的依赖。
    2. 拉取该股票最多 2400 根历史日K线数据（覆盖近9.6年的超长历史）以及全部除权除息事件数据。
    3. 将除权除息事件保存至数据库 xdxr_info 表中，防止数据丢失并支持因子的可追溯重构校验。
    4. 基于交易所标准前复权公式在本地计算每日复权因子。
    5. 筛选落在 start_date_str 至 end_date_str 区间的因子结果，利用 unique_adj_factor 约束进行
       ON CONFLICT DO UPDATE 批量覆盖写入数据库，确保因子链在发生新除权时历史数据整体刷新连续。
    """
    local_api = TdxHq_API()
    try:
        # A. 建立通达信 TCP 行情服务器连接
        connected = False
        for host, port in TDX_SERVERS:
            try:
                if local_api.connect(host, port):
                    connected = True
                    break
            except Exception:
                pass
                
        if not connected:
            print(f"  [FACTOR ERROR] 同步 {code} 复权因子失败: 无法连接行情服务器")
            return 0
            
        market = 1 if code.startswith('6') else 0
        
        # B. 获取历史日K线数据 (分段获取 3 次，共 2400 根以提供充足历史范围)
        all_bars = []
        for start in [0, 800, 1600]:
            try:
                bars = local_api.get_security_bars(9, market, code, start, 800)
                if bars:
                    all_bars.extend(bars)
                else:
                    break
            except Exception:
                break
                
        if not all_bars:
            print(f"  [FACTOR WARN] 未获取到 {code} 的任何历史日K线数据，跳过因子计算。")
            return 0
            
        df_k = pd.DataFrame(all_bars)
        df_k['trade_date'] = df_k['datetime'].apply(lambda x: x.split(' ')[0])
        df_k = df_k[['trade_date', 'close']].drop_duplicates(subset=['trade_date'])
        df_k = df_k.sort_values(by='trade_date', ascending=True).reset_index(drop=True)
        
        # C. 获取并过滤有效的除权除息事件数据
        xdxr_info = local_api.get_xdxr_info(market, code)
        valid_events = []
        if xdxr_info:
            for info in xdxr_info:
                year = info.get('year')
                month = info.get('month')
                day = info.get('day')
                date_str = f"{year}-{month:02d}-{day:02d}"
                
                fenhong = info.get('fenhong', 0.0) or 0.0
                songzhuangu = info.get('songzhuangu', 0.0) or 0.0
                peigu = info.get('peigu', 0.0) or 0.0
                peigujia = info.get('peigujia', 0.0) or 0.0
                
                # 只要存在实质性影响价格的送转、分红或配股行为，即判定为有效除权事件
                if fenhong > 0 or songzhuangu > 0 or (peigu > 0 and peigujia > 0):
                    valid_events.append({
                        'date': date_str,
                        'fenhong': fenhong,
                        'songzhuangu': songzhuangu,
                        'peigu': peigu,
                        'peigujia': peigujia
                    })
            valid_events.sort(key=lambda x: x['date'])
            
        # D. 将有效除权除息记录持久化保存至 xdxr_info 数据表中 (新增逻辑，规避数据丢失)
        if valid_events:
            xdxr_records = []
            for ev in valid_events:
                xdxr_records.append({
                    "c": code,
                    "n": name,
                    "d": ev['date'],
                    "fh": float(ev['fenhong']),
                    "sz": float(ev['songzhuangu']),
                    "pg": float(ev['peigu']),
                    "pgj": float(ev['peigujia'])
                })
            with engine.begin() as conn:
                sql_xdxr = text("""
                    INSERT INTO xdxr_info (code, name, xd_date, fenhong, songzhuangu, peigu, peigujia)
                    VALUES (:c, :n, :d, :fh, :sz, :pg, :pgj)
                    ON CONFLICT ON CONSTRAINT unique_stock_xdxr DO UPDATE
                    SET fenhong = EXCLUDED.fenhong, 
                        songzhuangu = EXCLUDED.songzhuangu, 
                        peigu = EXCLUDED.peigu, 
                        peigujia = EXCLUDED.peigujia,
                        name = EXCLUDED.name
                """)
                conn.execute(sql_xdxr, xdxr_records)
            print(f"  [XDXR] 成功持久化 {code} ({name}) 历史除权除息事件明细 ({len(xdxr_records)} 条记录)", flush=True)
            
        # E. 在本地计算每日前复权因子
        df_k['factor'] = 1.0
        processed_dates = set()
        
        # 按事件日期从新到老（从大到小）遍历除权记录
        for ev in sorted(valid_events, key=lambda x: x['date'], reverse=True):
            xd_date = ev['date']
            if xd_date in processed_dates:
                continue
            processed_dates.add(xd_date)
            
            # 在 K 线中寻找除权日之前的最后一个交易日 (即 pre_date)
            past_dates = df_k[df_k['trade_date'] < xd_date]
            if past_dates.empty:
                continue
                
            pre_idx = past_dates.index[-1]
            pre_row = df_k.loc[pre_idx]
            p_pre = float(pre_row['close'])
            
            # 计算交易所标准除权基准价公式
            numerator = p_pre - (ev['fenhong'] / 10.0) + (ev['peigu'] / 10.0) * ev['peigujia']
            denominator = 1.0 + (ev['songzhuangu'] / 10.0) + (ev['peigu'] / 10.0)
            p_base = numerator / denominator
            
            # 折算比例与累积乘算调整
            adj_ratio = p_base / p_pre
            df_k.loc[0:pre_idx, 'factor'] *= adj_ratio
            
        # F. 过滤出日期区间落在 start_date_str 到 end_date_str 范围内的因子结果
        df_filtered = df_k[(df_k['trade_date'] >= start_date_str) & (df_k['trade_date'] <= end_date_str)]
        
        if df_filtered.empty:
            return 0
            
        records = []
        for _, row in df_filtered.iterrows():
            records.append({
                "c": code,
                "n": name,
                "d": row['trade_date'],
                "f": float(row['factor'])
            })
            
        # G. 批量以覆盖模式存入数据库中
        with engine.begin() as conn:
            sql = text("""
                INSERT INTO adj_factor (code, name, trade_date, factor)
                VALUES (:c, :n, :d, :f)
                ON CONFLICT ON CONSTRAINT unique_adj_factor DO UPDATE 
                SET factor = EXCLUDED.factor, name = EXCLUDED.name
            """)
            conn.execute(sql, records)
            
        print(f"  [FACTOR] 成功通过本地通达信重构 {code} ({name}) 区间 {start_date_str} 至 {end_date_str} 的复权因子 ({len(records)} 条记录)", flush=True)
        return len(records)
        
    except Exception as e:
        print(f"  [FACTOR ERROR] 同步 {code} 复权因子失败: {e}", flush=True)
        return 0
    finally:
        try:
            local_api.disconnect()
        except Exception:
            pass

def save_ticks_to_db(engine, ticks, code, name, date_str):
    """
    将获取的原始成交明细进行增量内存级比对，并无损写入明细数据表。
    
    参数:
    engine (Engine): SQLAlchemy 数据库引擎对象。
    ticks (list): 原始逐笔交易明细字典列表，包含 'time', 'price', 'vol', 'buyorsell' 等字段。
    code (str): 股票代码（例如 '300144'）。
    name (str): 股票简称名称（例如 '宋城演艺'）。
    date_str (str): 成交明细交易日期，格式为标准服务器日期字符串 'YYYY-MM-DD'。
    
    返回值:
    int: 本次实际新增写入数据库的全新明细记录条数。
    
    说明:
    1. 为了解决程序重启和轮询时大量重复日志的问题，以及减小数据库压力，本方法在写入前会在内存中进行去重过滤。
    2. 从 data 表中快速检索该股票在 date_str 当天已存在的所有交易记录的唯一特征 (time, price, vol, buyorsell)。
    3. 构建哈希去重集合（Set），为了兼容浮点数精度差异，价格 price 一律使用 round(float(...), 4) 进行精度舍入。
    4. 只有不存在于哈希集合中的全新成交明细才组装进待插入列表 records，实现了 100% 精准的增量计数。
    5. 使用 ON CONFLICT DO NOTHING 批量安全写入全新的成交记录，避免引发唯一性冲突异常。
    """
    if not ticks:
        return 0
        
    # 1. 预查询数据库中该股票在指定日期已经存在的所有记录，构建特征哈希集合以在内存中过滤去重
    existing = set()
    try:
        with engine.connect() as conn:
            sql = text("""
                SELECT time, price, vol, buyorsell 
                FROM data 
                WHERE code = :code AND trade_date = :date_str
            """)
            result = conn.execute(sql, {"code": code, "date_str": date_str})
            for r in result:
                # 价格四舍五入到4位小数以完美兼容 Decimal 与 float 精度比对差异
                existing.add((r[0], round(float(r[1]), 4), int(r[2]), int(r[3])))
    except Exception as e:
        print(f"    [DB ERROR] 预查询 {code} 于 {date_str} 的已有成交明细发生异常: {e}")
        # 如果异常，为保障高容错性，将 existing 设为 None，退化为无内存比对过滤直接插入，由数据库唯一约束排重
        existing = None

    records = []
    for t in ticks:
        t_price = float(t['price'])
        t_vol = int(t['vol'])
        t_buyorsell = int(t['buyorsell'])
        t_time = t['time']
        
        # 如果集合有效，则对已存的相同明细直接过滤跳过，实现精准增量过滤
        if existing is not None:
            if (t_time, round(t_price, 4), t_vol, t_buyorsell) in existing:
                continue
                
        records.append({
            "code": code,
            "name": name,
            "trade_date": date_str,
            "time": t_time,
            "price": t_price,
            "vol": t_vol,
            "buyorsell": t_buyorsell
        })
        
    # 如果过滤后无任何全新明细，说明数据已完全同步，直接返回 0
    if not records:
        return 0
        
    with engine.begin() as conn:
        sql = text("""
            INSERT INTO data (code, name, trade_date, time, price, vol, buyorsell)
            VALUES (:code, :name, :trade_date, :time, :price, :vol, :buyorsell)
            ON CONFLICT ON CONSTRAINT unique_stock_data_tick DO NOTHING
        """)
        conn.execute(sql, records)
        
    return len(records)

def main():
    """
    命令行方式手动抓取主入口。
    
    参数:
    无（从 sys.argv 获取命令行入参）
    
    返回值:
    无
    
    说明:
    解析命令行参数，支持指定多个股票（逗号分隔）和日期区间。
    依序对每只股票拉取复权因子并循环逐日爬取原始逐笔数据入库。
    """
    if len(sys.argv) < 3:
        print("错误：参数缺失。")
        print("用法：python scrape_stock.py <股票代码(支持英文逗号分隔的多个)> <时间区间>")
        print("示例：python scrape_stock.py '300144, 002970' '260501-260515'")
        sys.exit(1)
        
    stocks_arg = sys.argv[1]
    date_range_arg = sys.argv[2]
    
    # 1. 解析股票列表
    codes = [c.strip() for c in stocks_arg.split(',') if c.strip()]
    
    # 2. 解析时间区间
    try:
        start_date_str, end_date_str = parse_date_range(date_range_arg)
    except Exception as e:
        print(f"日期区间解析错误: {e}")
        sys.exit(1)
        
    start_dt = datetime.strptime(start_date_str, "%Y-%m-%d")
    end_dt = datetime.strptime(end_date_str, "%Y-%m-%d")
    delta_days = (end_dt - start_dt).days
    
    # 根据跨度天数自动判定最适合的日志级别 (单日/5日汇总/月度归档)
    if delta_days == 0:
        log_mode = "daily"
    elif delta_days <= 90:
        log_mode = "weekly"
    else:
        log_mode = "monthly"
        
    print(f"=== 手动抓取启动：区间 {start_date_str} 至 {end_date_str}，共 {len(codes)} 只股票 [日志级别: {log_mode}] ===", flush=True)
    
    # 加载配置与连接
    config = load_config()
    engine = create_db_engine(config['db'])
    
    # 从数据库的 stock 表动态构建已录入股票的名称查找表，避免多余 API 请求
    db_names = {}
    try:
        with engine.connect() as conn:
            result = conn.execute(text("SELECT code, name FROM stock"))
            for r in result:
                db_names[r[0]] = r[1]
    except Exception as e:
        print(f"警告：从数据库读取股票名称映射失败: {e}", flush=True)
    
    api = TdxHq_API()
    
    try:
        if not ensure_api_connect(api):
            print("错误：无法连接到通达信行情服务器。", flush=True)
            sys.exit(1)
            
        for code in codes:
            # 确定股票简称
            name = db_names.get(code)
            if not name:
                print(f"  正在获取 {code} 的股票简称...", flush=True)
                name = get_stock_name_from_tdx(api, code)
            
            print(f"\n开始处理股票: {code} ({name})", flush=True)
            
            # A. 刷新并同步复权因子
            sync_stock_adj_factors(engine, code, name, start_date_str, end_date_str)
            
            # B. 逐日获取交易明细数据
            curr_date = start_dt
            
            # 初始化累加器用于非逐日日志模式
            accumulated_ticks = 0
            accumulated_days = 0
            period_start_str = start_date_str
            
            while curr_date <= end_dt:
                # 排除周末
                if curr_date.weekday() < 5:
                    date_s = curr_date.strftime("%Y-%m-%d")
                    # 重新连接行情接口，防止超时断线
                    ensure_api_connect(api)
                    ticks = fetch_historical_ticks(api, code, date_s)
                    if ticks:
                        inserted = save_ticks_to_db(engine, ticks, code, name, date_s)
                        accumulated_ticks += inserted
                    else:
                        inserted = 0
                    
                    accumulated_days += 1
                    
                    # 1. 逐日详细日志模式
                    if log_mode == "daily":
                        if ticks:
                            print(f"    {date_s}: 成功获取原始逐笔明细 {len(ticks)} 条，实际写入(去重后) {inserted} 条。", flush=True)
                        else:
                            print(f"    {date_s}: 未抓取到任何明细数据，跳过。", flush=True)
                            
                    # 2. 5日汇总日志模式
                    elif log_mode == "weekly":
                        # 判断是否已经累加了5个有数据的交易日，或者已到达结束日期之前的最后一个有效交易日
                        next_date = curr_date + timedelta(days=1)
                        is_last_active_day = True
                        temp_date = next_date
                        while temp_date <= end_dt:
                            if temp_date.weekday() < 5:
                                is_last_active_day = False
                                break
                            temp_date += timedelta(days=1)
                            
                        if accumulated_days >= 5 or is_last_active_day:
                            if accumulated_ticks > 0:
                                print(f"    [PROGRESS] {period_start_str} 至 {date_s} ({accumulated_days}个交易日) 累计写入去重明细 {accumulated_ticks} 条。", flush=True)
                            else:
                                print(f"    [PROGRESS] {period_start_str} 至 {date_s} ({accumulated_days}个交易日) 未抓取到任何明细数据。", flush=True)
                            # 重置累加器
                            accumulated_ticks = 0
                            accumulated_days = 0
                            period_start_str = next_date.strftime("%Y-%m-%d")
                            
                    # 3. 按月归档汇总模式
                    elif log_mode == "monthly":
                        next_date = curr_date + timedelta(days=1)
                        is_last_active_day = True
                        temp_date = next_date
                        while temp_date <= end_dt:
                            if temp_date.weekday() < 5:
                                is_last_active_day = False
                                break
                            temp_date += timedelta(days=1)
                            
                        # 判断明天是否跨月，或者是最后一个交易日
                        if next_date.month != curr_date.month or is_last_active_day:
                            month_str = curr_date.strftime("%Y-%m")
                            if accumulated_ticks > 0:
                                print(f"    [MONTHLY] {month_str} 归档成功: 处理 {accumulated_days} 个交易日，累计写入去重明细 {accumulated_ticks} 条。", flush=True)
                            else:
                                print(f"    [MONTHLY] {month_str} 归档成功: 处理 {accumulated_days} 个交易日，未抓取到任何明细数据。", flush=True)
                            # 重置累加器
                            accumulated_ticks = 0
                            accumulated_days = 0
                            
                curr_date += timedelta(days=1)
                
        print("\n=== 手动抓取任务处理完毕 ===", flush=True)
        
    finally:
        try:
            api.disconnect()
        except Exception:
            pass

if __name__ == "__main__":
    main()
