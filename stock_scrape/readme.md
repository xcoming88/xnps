conda activate xtock
which python
pm2 start /home/share/xnps/stock_scrape/auto_stock.py --name "auto_stock" --interpreter "/root/miniconda3/envs/xstock/bin/python" --time

pm2 start node /home/share/stock/app/web/server/start.js --name "web_stock" --time
