# -*- coding: utf-8 -*-
"""
@file: auto_stock.py
@description: 智能股票自动抓取与双API并行同步调度管理器。
              1. 启动即自检：从数据库读取每只配置股票的最近一条记录时间。
              2. 双 API 物理长连接隔离设计：
                 - api_history: 后台专属历史补齐线程独占，新老股票依次排队做历史追赶下载。
                 - api_realtime: 后台专属实时同步线程独占，批量同步今日日内最新逐笔。
              3. 线程安全交接：使用共享集合 realtime_active_codes 标记已完成历史追齐的股票。
              4. 智能交易时间感知静默：实时线程在周末和工作日非交易时段自动断连并深度休眠，
                 同时利用上证指数日K线在 09:16 之后进行开盘自检，排除法定假节日休市。
"""

import time
import os
import sys
import threading
from datetime import datetime, timedelta
from sqlalchemy import text
from pytdx.hq import TdxHq_API

# 确保能正常导入同目录下的 scrape_stock 模块
sys.path.append(os.path.dirname(__file__))
from scrape_stock import (
    load_config,
    create_db_engine,
    ensure_api_connect,
    fetch_historical_ticks,
    sync_stock_adj_factors,
    save_ticks_to_db
)

def get_latest_tick_datetime(engine, code):
    """
    获取数据库中指定股票最新的交易记录日期和具体交易时间（HH:MM）。
    
    参数:
    engine (Engine): SQLAlchemy 数据库引擎对象。
    code (str): 股票代码（例如 '300144'）。
    
    返回值:
    tuple: (trade_date_str, time_str) 元组，表示最新的交易日期 and 时间。若数据库无记录则返回 (None, None)。
    
    说明:
    查询 data 表中对应股票最新的一笔记录，返回标准化日期和时间以用于完整度校验。
    """
    with engine.connect() as conn:
        sql = text("""
            SELECT trade_date, time 
            FROM data 
            WHERE code = :code 
            ORDER BY trade_date DESC, time DESC 
            LIMIT 1
        """)
        row = conn.execute(sql, {"code": code}).fetchone()
        if row:
            return row[0].strftime("%Y-%m-%d"), row[1]
    return None, None

def is_date_data_complete(db_date, db_time, today_str):
    """
    智能判定数据库中指定日期的交易数据是否已经是完整状态（无需再次补录）。
    
    参数:
    db_date (str): 数据库中最新一条记录的交易日期，格式为 'YYYY-MM-DD'。
    db_time (str): 数据库中最新一条记录的交易时间，格式为 'HH:MM'。
    today_str (str): 今日服务器日期字符串，格式为 'YYYY-MM-DD'。
    
    返回值:
    bool: 若已完整返回 True，否则返回 False（表示中途重启或有数据遗漏，需要补录）。
    
    说明:
    1. 历史日期（db_date < today_str）：如果最后一条记录时间已达到 15:00，则该历史日数据必然完整。
    2. 今日日期（db_date == today_str）：
       - 若当前处于开盘前（09:30 前），视作完整；
       - 若当前处于午休阶段（11:30 至 13:00），如果最后一条时间已达到 11:30，说明上午盘数据已完整，视作完整；
       - 若当前处于收盘后（15:00 后），如果最后一条时间已达到 15:00，说明全天数据已完整，视作完整；
       - 其余正在连续竞价的时段（如 10:30 或 14:00 重启），视作不完整，触发今天自开盘起的增量补齐下载。
    """
    if not db_date or not db_time:
        return False
        
    # 如果是早于今天的历史交易日，只要最后一条时间达到 15:00，就说明已经抓全了
    if db_date < today_str:
        return db_time >= "15:00"
        
    # 如果是今天，需要根据当前系统所处的具体时间段，做极其细腻的完整度判定
    if db_date == today_str:
        now_time_str = datetime.now().strftime("%H:%M:%S")
        
        # A. 开盘前准备阶段 (09:30 前)：今日尚未产生数据是正确的，视作完整
        if now_time_str < "09:30:00":
            return True
            
        # B. 午间休市阶段 (11:30 至 13:00)：如果最新记录已经收到了 11:30，说明上午已经抓完，下午还没开始，视作完整
        if "11:30:00" <= now_time_str < "13:00:00":
            return db_time >= "11:30"
            
        # C. 已经收盘阶段 (15:00 之后)：如果最新记录已经达到了 15:00，说明全天已经抓完，视作完整
        if now_time_str >= "15:00:00":
            return db_time >= "15:00"
            
    # 其余连续竞价交易期间（如重启时已经到了 10:30 或 14:15），由于数据可能存在断点，判定为不完整以安全触发增量补录
    return False

def is_active_trading_hour():
    """
    判断当前服务器时间是否落在A股的交易活跃时段内。
    
    参数:
    无
    
    返回值:
    bool: 若当前处于工作日且在 A 股交易准备及盘中时间（09:10-11:35 或 12:55-15:05）返回 True，否则返回 False。
    
    说明:
    A股的标准连续竞价交易时间为 09:30-11:30 以及 13:00-15:00。
    在此区间前后保留约 5-20 分钟的提前苏醒与收盘结算缓冲，作为活跃数据同步时间段。
    """
    now = datetime.now()
    # 周六（5）和周日（6）直接返回不活跃
    if now.weekday() >= 5:
        return False
        
    current_time = now.time()
    
    # 盘前准备至早盘休市缓冲（09:10:00 至 11:35:00）
    morning_start = datetime.strptime("09:10:00", "%H:%M:%S").time()
    morning_end = datetime.strptime("11:35:00", "%H:%M:%S").time()
    
    # 午盘开始至收盘结算缓冲（12:55:00 至 15:05:00）
    afternoon_start = datetime.strptime("12:55:00", "%H:%M:%S").time()
    afternoon_end = datetime.strptime("15:05:00", "%H:%M:%S").time()
    
    if (morning_start <= current_time <= morning_end) or (afternoon_start <= current_time <= afternoon_end):
        return True
        
    return False

def is_trading_day_today(api):
    """
    通过上证指数（000001）的最近一根日K线日期，判断今天是否为A股的实际交易日。
    
    参数:
    api (TdxHq_API): 已连接成功的通达信行情 API 实例。
    
    返回值:
    bool: 若今天为正常开盘交易日返回 True，若今天为法定节假日休市返回 False。
    
    说明:
    1. 上证指数的日K线仅在实际交易日才会生成或包含当天。
    2. 使用 get_security_bars 获取上证指数（市场代码为 1，代码 '000001'）最近的 1 根日 K 线。
    3. 获取其 'datetime' 字段日期部分，如果其与今日服务器日期（'yyyy-MM-dd'）一致，则代表今天必然是正常交易日。
    """
    try:
        # 市场代码：上海为 1，深圳为 0。上证指数在上海市场，代码为 '000001'
        # 9 代表日线，0 代表从最最新一根起，1 代表拉取 1 根
        bars = api.get_security_bars(9, 1, '000001', 0, 1)
        if bars:
            latest_bar_date = bars[0]['datetime'].split(' ')[0] # 提取 yyyy-MM-dd
            today_str = datetime.now().strftime("%Y-%m-%d")
            return latest_bar_date == today_str
    except Exception as e:
        print(f"  [TRADE DAY CHECK ERROR] 校验今日交易日状态异常: {e}")
    return False

def run_historical_sync_thread(engine, stocks, start_date_parsed, today_str, realtime_active_codes, lock):
    """
    后台历史数据自检、完整度评估与断点增量补齐线程入口。
    
    参数:
    engine (Engine): SQLAlchemy 数据库引擎对象。
    stocks (list): 股票配置列表（含 code 和 name）。
    start_date_parsed (str): 从 config.json 解析得到的最早历史补录起点日期（格式 'yyyy-MM-dd'）。
    today_str (str): 今日服务器日期字符串（格式 'yyyy-MM-dd'）。
    realtime_active_codes (set): 共享的已追齐历史、可供实时同步 of 股票代码集合。
    lock (Lock): 保护共享集合的线程锁。
    
    返回值:
    无
    
    说明:
    1. 启动专属行情连接：创建线程本地的 api_history 实例，彻底隔离网络 IO。
    2. 遍历股票配置：自检最近的交易记录。
       - 获取最新一条记录的交易日期和时间。
       - 使用 is_date_data_complete 判断该日期的数据是否已经完整。
       - 若数据完整，则历史补录起点推移到下一天（db_date + 1天）。
       - 若数据不完整（如中途重启、未抓全等），起点设为当天（db_date），重新拉取该天数据。内存比对过滤会自动补充遗漏部分。
    3. 逐日循环补齐（直至今天 today_str）：使用 api_history 串行同步复权因子及成交明细。
    4. 补齐历史完毕后，立即将其 code 安全放入 realtime_active_codes 移交实时同步。
    5. 所有股票自检与历史补齐处理结束后，断开 TCP 连接并安全退出历史线程。
    """
    print("\n>>> [HISTORY THREAD] 后台历史补齐线程已成功启动。")
    api_history = TdxHq_API()
    
    try:
        # 1. 建立通达信行情长连接
        if not ensure_api_connect(api_history):
            print("  [HISTORY ERROR] 历史同步线程连接通达信行情服务器失败，请重启检查。")
            return
            
        today_dt = datetime.strptime(today_str, "%Y-%m-%d")
        
        # 2. 依次对每只股票排队自检和补录
        for s in stocks:
            code = s['code']
            name = s['name']
            
            db_date, db_time = get_latest_tick_datetime(engine, code)
            
            # 确定补录的起点
            if db_date is None:
                start_date_str = start_date_parsed
                print(f"  [HISTORY] 发现新股票 {code} ({name})，将自配置起点 {start_date_str} 启动排队全量补录。")
            else:
                # 校验最后一天的数据是否已经完整
                if is_date_data_complete(db_date, db_time, today_str):
                    # 如果数据已收全，补录起点为下一天
                    next_dt = datetime.strptime(db_date, "%Y-%m-%d") + timedelta(days=1)
                    start_date_str = next_dt.strftime("%Y-%m-%d")
                    print(f"  [HISTORY] 股票 {code} ({name}) 历史已追齐到 {db_date} ({db_time}) 且数据完整。自下一天 {start_date_str} 起继续检查。")
                else:
                    # 如果不完整，补录起点为当天（进行断点增量补录）
                    start_date_str = db_date
                    print(f"  [HISTORY] 股票 {code} ({name}) 最后记录于 {db_date} ({db_time})，判定数据不完整。启动断点增量补录。")
            
            # 执行前复权因子的刷新
            try:
                sync_stock_adj_factors(engine, code, name, start_date_str, today_str)
            except Exception as fe:
                print(f"  [HISTORY ERROR] {code} ({name}) 计算复权因子失败: {fe}")
                
            # 逐日下载历史明细数据（直到今天）
            curr_date = datetime.strptime(start_date_str, "%Y-%m-%d")
            while curr_date <= today_dt:
                # 仅在工作日补录
                if curr_date.weekday() < 5:
                    date_s = curr_date.strftime("%Y-%m-%d")
                    # 重新拉取连接防止超时断线
                    ensure_api_connect(api_history)
                    try:
                        ticks = fetch_historical_ticks(api_history, code, date_s)
                        if ticks:
                            inserted = save_ticks_to_db(engine, ticks, code, name, date_s)
                            if inserted > 0:
                                print(f"    [HISTORY 补录] {code} ({name}) {date_s}: 抓取原始交易 {len(ticks)} 条，新增写入 {inserted} 条。")
                            else:
                                print(f"    [HISTORY 补录] {code} ({name}) {date_s}: 无需新增（共 {len(ticks)} 条记录已同步）。")
                        else:
                            print(f"    [HISTORY 补录] {code} ({name}) {date_s}: 无交易数据。")
                    except Exception as te:
                        print(f"    [HISTORY ERROR] {code} ({name}) 在 {date_s} 抓取失败: {te}")
                curr_date += timedelta(days=1)
                
            print(f"  [HISTORY] 股票 {code} ({name}) 后台历史数据补齐任务处理完成。已移交至实时同步。")
            with lock:
                realtime_active_codes.add(code)
                
    except Exception as e:
        print(f"  [HISTORY THREAD EXCEPTION] 历史同步主逻辑发生异常: {e}")
    finally:
        try:
            api_history.disconnect()
            print(">>> [HISTORY THREAD] 历史同步线程任务完毕，已主动断开网络连接并退出。")
        except Exception:
            pass

def run_realtime_sync_thread(engine, split_minute, realtime_active_codes, code_to_name_map, lock):
    """
    智能交易时间感知的实时高频抓取线程入口。
    
    参数:
    engine (Engine): SQLAlchemy 数据库引擎对象。
    split_minute (int): 实时轮询时间间隔（分钟）。
    realtime_active_codes (set): 共享的已追齐历史、可供实时同步的股票代码集合。
    code_to_name_map (dict): 股票代码到名称的快速映射字典。
    lock (Lock): 保护共享集合的线程锁。
    
    返回值:
    无
    
    说明:
    1. 在 while True 中进行无限轮询，但具备极高智慧的“智能休眠与断连”。
    2. 周末（周六、周日）直接断开连接，静默睡眠 5 分钟，完全不请求数据。
    3. 工作日的非交易时段（如 15:05 至次日 09:10，11:35 至 12:55）：
       - 主动断开当前物理连接，节省服务器资源及防屏蔽。
       - 休眠 3 分钟，不做任何网络请求。
    4. 工作日交易时段（09:10-11:35，12:55-15:05）：
       - 自动“苏醒”，建立 TCP 网络行情连接。
       - 自检今天是否是交易日（只在 09:16 之后进行检测）。若大盘指数今天无K线产生，说明今天是法定假节日休市。
         直接记录日志后主动断连，并一路休眠至今天 15:05 之后。
       - 若是开盘交易日，读取 realtime_active_codes 中的全部代码，批量同步今日日内最新逐笔交易，然后 sleep。
    """
    print("\n>>> [REALTIME THREAD] 智能实时轮询线程已成功启动。")
    api_realtime = TdxHq_API()
    
    # 状态变量：标记今天是否已经做过了“法定节假日”判定，避免重复查询大盘K线
    checked_holiday_date = None
    is_today_holiday = False
    
    while True:
        try:
            now = datetime.now()
            today_str = now.strftime("%Y-%m-%d")
            
            # 如果日期变了，重置假节日判断标志
            if checked_holiday_date != today_str:
                checked_holiday_date = today_str
                is_today_holiday = False
                
            # 1. 周末检测：周六、周日完全休眠且断开连接
            if now.weekday() >= 5:
                try:
                    api_realtime.disconnect()
                except Exception:
                    pass
                time.sleep(300)
                continue
                
            # 2. 交易活跃时段自检：非活跃时段完全休眠且断开连接
            if not is_active_trading_hour():
                try:
                    api_realtime.disconnect()
                except Exception:
                    pass
                time.sleep(180)
                continue
                
            # 3. 已经确认为节假日，直接休眠到收盘结算时间（15:05）以后
            if is_today_holiday:
                try:
                    api_realtime.disconnect()
                except Exception:
                    pass
                time.sleep(180)
                continue
                
            # 4. 进入交易活跃时段，开始苏醒并连接 API
            if not ensure_api_connect(api_realtime):
                print(f"  [{datetime.now().strftime('%H:%M:%S')}][REALTIME] 实时连接行情服务器失败，30秒后将尝试重连...")
                time.sleep(30)
                continue
                
            # 5. 如果当前时间在 09:16 之后，且今天还没有做过交易日判定，进行判定
            current_time_str = now.strftime("%H:%M:%S")
            if current_time_str >= "09:16:00" and not is_today_holiday:
                if not is_trading_day_today(api_realtime):
                    # 确定今天是法定节假日/休市
                    is_today_holiday = True
                    print(f"  [{datetime.now().strftime('%H:%M:%S')}][REALTIME INFO] 经自检上证指数K线判定，今天（{today_str}）为法定假节日或休市日，实时同步自动转为静默状态。")
                    try:
                        api_realtime.disconnect()
                    except Exception:
                        pass
                    continue
                    
            # 6. 获取当前已被激活可以抓取实时的股票列表
            with lock:
                active_codes = list(realtime_active_codes)
                
            if not active_codes:
                # 还没有任何股票历史数据追齐（如程序启动时，正在全量下载新股历史数据）
                # 打印提示，但不进行 API 请求，直接休眠
                print(f"  [{datetime.now().strftime('%H:%M:%S')}][REALTIME] 当前暂无已追齐历史的活跃股票。等待历史线程移交...")
                time.sleep(30)
                continue
                
            # 7. 批量获取今日逐笔明细
            for code in active_codes:
                name = code_to_name_map.get(code, "监控股票")
                market = 1 if code.startswith('6') else 0
                
                try:
                    ensure_api_connect(api_realtime)
                    # 实时获取最新 2000 笔明细
                    ticks = api_realtime.get_transaction_data(market, code, 0, 2000)
                    if ticks:
                        inserted = save_ticks_to_db(engine, ticks, code, name, today_str)
                        if inserted > 0:
                            print(f"  [{datetime.now().strftime('%H:%M:%S')}][REALTIME] 实时同步 {code} ({name}) 新追加 {inserted} 条明细。")
                except Exception as e:
                    print(f"  [{datetime.now().strftime('%H:%M:%S')}][REALTIME ERROR] 抓取股票 {code} 异常: {e}")
                    
            # 等待 split_minute 分钟
            time.sleep(split_minute * 60)
            
        except KeyboardInterrupt:
            print("\n  [REALTIME] 收到手动终止信号，退出实时同步主循环。")
            break
        except Exception as ge:
            print(f"  [REALTIME THREAD GE] 实时同步线程发生非预期异常: {ge}，30秒后恢复...")
            time.sleep(30)
            
    try:
        api_realtime.disconnect()
    except Exception:
        pass

def main():
    """
    智能股票自动抓取与同步管理器主入口。
    
    参数:
    无
    
    返回值:
    无
    
    说明:
    1. 载入系统 config.json 的数据库连接配置、最早开始时间 startDate 以及实时轮询间隔 splitMinute。
    2. 从数据库的 stock 表中动态获取最新待监控同步的股票列表（满足重启后自检新增/删除股票的要求）。
    3. 声明线程安全的共享集合 realtime_active_codes 并创建同步线程锁。
    4. 分别拉起后台“历史补录排队线程”与“智能交易时间感知实时同步线程”。
    5. 主线程通过 time.sleep 持续常驻，监听并维持整个同步系统的运转。
    """
    print("=========================================================")
    print("      智能股票自动抓取与双API并行同步调度管理器 启动")
    print("=========================================================")
    
    # 1. 载入配置与引擎
    config = load_config()
    engine = create_db_engine(config['db'])
    
    start_date_config = config.get('startDate', '20260101')
    # 格式化 YYYYMMDD 为 YYYY-MM-DD
    start_date_parsed = f"{start_date_config[0:4]}-{start_date_config[4:6]}-{start_date_config[6:8]}"
    
    split_minute = config.get('splitMinute', 1)
    
    # 2. 从数据库的 stock 表中动态获取待监控同步的股票列表（重启自检）
    stocks = []
    try:
        with engine.connect() as conn:
            result = conn.execute(text("SELECT code, name FROM stock ORDER BY id ASC"))
            for r in result:
                stocks.append({'code': r[0], 'name': r[1]})
    except Exception as e:
        print(f"错误：从数据库读取监控股票列表失败: {e}")
        sys.exit(1)
        
    if not stocks:
        print("错误：数据库 stock 表中未发现任何待监控股票记录。请先通过网页端添加股票。")
        sys.exit(1)
        
    print(f"  [启动自检] 监测到当前监控股票共 {len(stocks)} 只。")
    
    # 构建股票代码到简称的全局快速查找映射，供实时同步线程使用
    code_to_name_map = {s['code']: s['name'] for s in stocks}
    
    # 3. 初始化共享状态与线程锁
    realtime_active_codes = set()
    lock = threading.Lock()
    
    today = datetime.now()
    today_str = today.strftime("%Y-%m-%d")
    
    # 4. 启动历史同步排队后台子线程
    history_thread = threading.Thread(
        target=run_historical_sync_thread,
        args=(engine, stocks, start_date_parsed, today_str, realtime_active_codes, lock),
        name="HistorySyncThread",
        daemon=True
    )
    
    # 5. 启动智能交易时间感知的实时同步后台子线程
    realtime_thread = threading.Thread(
        target=run_realtime_sync_thread,
        args=(engine, split_minute, realtime_active_codes, code_to_name_map, lock),
        name="RealtimeSyncThread",
        daemon=True
    )
    
    history_thread.start()
    realtime_thread.start()
    
    print("  [SYSTEM] 历史补齐线程与实时同步线程已成功并发启动。")
    print("=========================================================")
    
    # 6. 主线程维持阻塞状态，使守护线程后台运转
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        print("\n=========================================================")
        print("      智能股票自动抓取同步管理器已收到终止指令，安全退出")
        print("=========================================================")

if __name__ == "__main__":
    main()
