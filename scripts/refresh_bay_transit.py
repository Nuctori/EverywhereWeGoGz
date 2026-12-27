"""Read official, public sources only. No predicted times are written to disk."""
import argparse
import csv
import datetime as dt
import io
import json
import os
import re
import zipfile
from pathlib import Path

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry
from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parents[1] / 'src/data'
GTFS = 'https://static.data.gov.hk/td/pt-headway-tc/gtfs.zip'
AIRPORT = 'https://www.szairport.com'
INDEX = '/szairport/lwgdgd/202008/3614976bbe9d482a9955c56186f1e5cf.shtml'
LOCAL = '/szairport/jcdb/zlm_tt.shtml'


def require(ok, message):
    if not ok:
        raise ValueError(message)


def read_url(client, url, limit):
    with client.get(url, stream=True, timeout=(10, 35), allow_redirects=False) as response:
        require(response.status_code == 200, f'HTTP {response.status_code}')
        data = bytearray()
        for block in response.iter_content(65536):
            data.extend(block)
            require(len(data) <= limit, 'unexpected body size')
    return bytes(data)


def routes(blob):
    with zipfile.ZipFile(io.BytesIO(blob)) as archive:
        require(archive.getinfo('routes.txt').file_size < 2_000_000, 'unexpected routes file')
        with archive.open('routes.txt') as f:
            items = [[r['route_short_name'], r['route_long_name'], r['agency_id'], r['route_id']]
                     for r in csv.DictReader(io.TextIOWrapper(f, encoding='utf-8-sig')) if r['route_type'] == '3']
    require(len(items) >= 1800 and len({r[3] for r in items}) == len(items), 'missing or duplicate routes')
    require(all(all(row) for row in items), 'missing route label')
    return sorted(items)


def text(node):
    return ' '.join(node.get_text(' ', strip=True).split())


def city_buses(page):
    result = []
    for table in page.select('table'):
        headers = [text(c) for c in table.select('thead th')]
        if len(headers) != 3 or '票价' not in headers[2]:
            continue
        rows = [[text(c) for c in r.select('td')] for r in table.select('tbody tr')]
        stops = [[re.sub(r'^\d+', '', r[0]), r[1]] for r in rows if len(r) == 2]
        service = next((r[0] for r in rows if len(r) == 1 and '运营时间' in r[0]), '')
        require(stops and service and all(s[0] and s[1] for s in stops), 'incomplete airport service')
        result.append(dict(name=headers[0], route=headers[1], stops=stops, hours=service.split('购票')[0].strip()))
    require(len(result) >= 12, 'airport express coverage drop')
    return result


def airport(client):
    def page(path):
        return BeautifulSoup(read_url(client, AIRPORT + path, 2_000_000), 'html.parser', from_encoding='utf-8')
    index = page(INDEX)
    links = {text(a): a['href'] for a in index.select('a[href]') if re.fullmatch(r'/szairport/lwgdgd/\d{6}/[\da-f]+\.shtml', a['href'])}
    require(6 <= len(links) <= 15, 'unexpected airport navigation')
    cities = []
    for name, path in links.items():
        soup = index if path == INDEX else page(path)
        rows = []
        for table in soup.select('table'):
            trs = table.select('tr')
            if not trs:
                continue
            titles = [text(c).replace(' ', '') for c in trs[0].select('th,td')]
            if titles[:6] != ['线路', '途经站点', '终点站', '发车时间', '票价', '全程时间']:
                continue
            for tr in trs[1:]:
                cells = [text(c) for c in tr.select('td')]
                if not any(cells):
                    continue
                require(len(cells) == 8 and all(cells[i] for i in [2, 3, 4]), 'airport table changed')
                rows.append(dict(destination=cells[2], via=cells[1], hours=cells[3], fare=cells[4], duration=cells[5], boarding=cells[7]))
        require(rows, 'missing intercity services')
        cities.append(dict(city=name, url=AIRPORT + path, buses=rows))
    require(sum(bool(c['buses']) for c in cities) >= 5, 'missing cities')
    return dict(cities=cities, local=city_buses(page(LOCAL)))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--direct', action='store_true')
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    today = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=8)).date()
    with requests.Session() as client:
        client.trust_env = not args.direct
        client.mount('https://', HTTPAdapter(max_retries=Retry(total=2, backoff_factor=1, status_forcelist=(502, 503, 504))))
        for key in ['hk-routes', 'sz-airport']:
            path = ROOT / f'{key}.json'
            old = json.loads(path.read_text(encoding='utf8')) if path.exists() else None
            if key == 'hk-routes' and old and os.getenv('GITHUB_EVENT_NAME') == 'schedule' and (today - dt.date.fromisoformat(old['date'])).days < 14:
                continue
            try:
                data = routes(read_url(client, GTFS, 32_000_000)) if key == 'hk-routes' else airport(client)
                if key == 'hk-routes':
                    count = len(data)
                    require(not old or count >= len(old['data']) * .85, 'route coverage drop')
                else:
                    count = sum(len(c['buses']) for c in data['cities']) + len(data['local'])
                    if old:
                        previous = old['data']
                        require({c['city'] for c in previous['cities']} <= set(c['city'] for c in data['cities']), 'missing airport city')
                        require(count >= .85 * (sum(len(c['buses']) for c in previous['cities']) + len(previous['local'])), 'airport coverage drop')
                print(key, count, 'records')
                if old and old['data'] == data and key != 'hk-routes':
                    continue
                if not args.dry_run:
                    temp = path.with_suffix('.tmp')
                    temp.write_text(json.dumps(dict(date=today.isoformat(), data=data), ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf8', newline='\n')
                    os.replace(temp, path)
            except (requests.RequestException, ValueError, KeyError, zipfile.BadZipFile, csv.Error) as exc:
                if args.dry_run or not old:
                    raise
                print(f'::warning::{key}: {exc}; retaining previous data')


if __name__ == '__main__':
    main()
