"""Public timetable index. Never convert a stop directory or headway into trips."""
import argparse
import datetime as dt
import json
import os
import re
from pathlib import Path

import requests
from bs4 import BeautifulSoup
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

TARGET = Path(__file__).resolve().parents[1] / 'src/data/public-bus.json'
TIL = 'https://www.tilchinalink.com/'


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def text(node):
    return ' '.join(node.get_text(' ', strip=True).split())


def schedules(page):
    rows = []
    for row in page.select('table tbody tr'):
        link = row.select_one('a[href]')
        match = re.fullmatch(r'schedule_detail\.php\?id=(\d+)', link['href']) if link else None
        label = re.fullmatch(r'(.+?)（(20\d\d)年(\d{1,2})月）', text(row.select_one('td')))
        require(match and label, 'unexpected timetable row')
        month = dt.date(int(label[2]), int(label[3]), 1)
        rows.append(dict(id=int(match[1]), name=label[1], month=month.strftime('%Y-%m')))
    require(len(rows) >= 15 and len({r['id'] for r in rows}) == len(rows), 'incomplete timetable index')
    return sorted(rows, key=lambda r: r['month'], reverse=True)


def stations(page):
    regions = {o['value']: text(o).removeprefix('中国-') for o in page.select('#district-filter option[value]') if o['value'].isdigit()}
    result = []
    for node in page.select('.select-filter-item[data-type][data-name]'):
        area = regions.get(node.get('data-filter'))
        role = node['data-type']
        name = node['data-name'].strip()
        require(area and role in ('pickup', 'dropoff') and 0 < len(name) < 150, 'invalid station')
        result.append(dict(area=area, name=name, pickup=role == 'pickup'))
    for role in (True, False):
        require(sum(r['pickup'] == role for r in result) >= 170, 'station direction missing')
    return list({(r['area'], r['name'], r['pickup']): r for r in result}.values())


def notices(page):
    rows = []
    for a in page.select('h4 a[href^="news.php?id="]'):
        match = re.fullmatch(r'news\.php\?id=(\d+)', a['href'])
        date = re.search(r'\b20\d\d-\d\d-\d\d\b', text(a.parent.parent))
        require(match and date and text(a), 'invalid notice')
        rows.append(dict(id=int(match[1]), name=text(a), date=dt.date.fromisoformat(date[0]).isoformat()))
    require(rows, 'no notices')
    return rows[:6]


def bridge(page):
    content = text(page)
    require('车票以港币定价' in content and '06:00-23:59' in content and '24:00-翌日05:59' in content, 'fare terms changed')
    interval = re.search(r'全日24小时服务，繁忙时段每(\d+)分钟一班；非繁忙时段每(\d+至\d+)分钟一班；深宵时段每(\d+至\d+)分钟一班', content)
    require(interval, 'headway terms changed')
    fares = []
    for table in page.select('table')[:2]:
        cells = [text(c) for c in table.select('th,td')]
        require(len(cells) == 11 and cells[1:7] == ['正价票价', '优惠票价', '日间', '夜间', '日间', '夜间'], 'unknown fare layout')
        require(all(c.isdigit() and 0 < int(c) < 500 for c in cells[7:]), 'invalid fare')
        fares.append(dict(name=cells[0], day=int(cells[7]), night=int(cells[8])))
    require({r['name'] for r in fares} == {'港珠线', '港澳线'}, 'missing bridge route')
    return dict(minutes=[s.replace('至', '–') for s in interval.groups()], fares=fares)


def ticket(page):
    require('广州-香港市区单程车票' in text(page.title), 'ticket product changed')
    price = page.select_one('.retail_price')
    require(price and '¥' in text(price) and '起' in text(price), 'price terms missing')
    amount = float(text(price.select_one('em')))
    require(0 < amount < 1000, 'invalid ticket price')
    return dict(cny=amount)


SOURCES = {
    'schedules': (TIL + 'schedule_details.php?lang=sc', schedules),
    'stations': (TIL + 'stations.php?lang=sc', stations),
    'notices': (TIL + 'news.php?lang=sc', notices),
    'bridge': ('https://www.hzmb.gov.hk/sc/cross-boundary.html', bridge),
    'ticket': ('https://m.gdcts.com/product/line/detail/id/16523/plan_id/317911', ticket),
}


def refresh(session, old, today, strict=False):
    output = old.copy()
    failed = []
    for key, (url, parse) in SOURCES.items():
        try:
            response = session.get(url, timeout=(8, 18), allow_redirects=False)
            require(response.status_code == 200 and len(response.content) <= 2_000_000, f'HTTP {response.status_code} or oversized page')
            data = parse(BeautifulSoup(response.content, 'html.parser', from_encoding='utf-8'))
            previous = old.get(key, {}).get('data', [])
            if key in ('stations', 'schedules'):
                require(len(data) >= len(previous) * 0.85, 'coverage drop')
            if key == 'schedules':
                versions = {r['id']: r['month'] for r in previous}
                require(all(r['month'] >= versions.get(r['id'], '') for r in data), 'schedule regression')
            if data != previous:
                output[key] = dict(url=url, changed=today, data=data)
            print(f'{key}: {len(data)} entries, changed={data != previous}')
        except (ValueError, TypeError, AttributeError, KeyError, requests.RequestException) as exc:
            failed.append(key)
            print(f'::warning::{key}: {type(exc).__name__}; keeping previous snapshot')
    require(set(output) == set(SOURCES), 'missing initial snapshot: ' + ', '.join(failed))
    require(not (strict and failed), 'unavailable: ' + ', '.join(failed))
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf8') as summary:
            summary.write(f'跨境公开资料：成功 {len(SOURCES) - len(failed)}/{len(SOURCES)}，保留旧版：{", ".join(failed) or "无"}\n')
    return output


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--direct', action='store_true', help='Ignore local proxy and netrc configuration')
    args = parser.parse_args()
    today = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=8)).date().isoformat()
    old = json.loads(TARGET.read_text(encoding='utf8')) if TARGET.exists() else {}
    with requests.Session() as client:
        if args.direct:
            client.trust_env = False
        client.mount('https://', HTTPAdapter(max_retries=Retry(total=2, backoff_factor=1, status_forcelist=(502, 503, 504))))
        result = refresh(client, old, today, args.dry_run)
    if result != old and not args.dry_run:
        temp = TARGET.with_suffix('.tmp')
        temp.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf8', newline='\n')
        os.replace(temp, TARGET)
