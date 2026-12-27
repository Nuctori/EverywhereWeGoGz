import json
import unittest
from unittest.mock import Mock

from bs4 import BeautifulSoup
from refresh_public_bus import TARGET, SOURCES, bridge, refresh, schedules, stations, ticket


class PublicBusTests(unittest.TestCase):
    def setUp(self):
        self.snapshot = json.loads(TARGET.read_text(encoding='utf8'))

    def test_snapshot(self):
        self.assertEqual(set(self.snapshot), set(SOURCES))
        for key, (url, _) in SOURCES.items():
            self.assertEqual(self.snapshot[key]['url'], url)
        rows = self.snapshot['stations']['data']
        for flag in (True, False):
            self.assertGreaterEqual(sum(r['pickup'] is flag for r in rows), 170)
        self.assertGreaterEqual(len(self.snapshot['schedules']['data']), 15)
        self.assertEqual({row['name'] for row in self.snapshot['bridge']['data']['fares']}, {'港珠线', '港澳线'})

    def test_invalid_pages(self):
        for parse in (bridge, stations, schedules):
            with self.assertRaises(ValueError):
                parse(BeautifulSoup('<html>maintenance</html>', 'html.parser'))
        with self.assertRaises(ValueError):
            ticket(BeautifulSoup('<title>另一个产品</title><em>10</em>', 'html.parser'))

    @unittest.mock.patch.dict('os.environ', {'GITHUB_STEP_SUMMARY': ''})
    @unittest.mock.patch('builtins.print')
    def test_partial_failure(self, _log):
        session = Mock()
        html = '<title>广州-香港市区单程车票</title><span class="retail_price">¥<em>101</em>起</span>'
        session.get.side_effect = lambda url, **kw: Mock(status_code=200 if url == SOURCES['ticket'][0] else 503, content=html.encode())
        result = refresh(session, self.snapshot, '2026-12-28')
        self.assertEqual(result['ticket']['data']['cny'], 101)
        self.assertEqual(result['stations'], self.snapshot['stations'])
        with self.assertRaises(ValueError):
            refresh(session, self.snapshot, '2026-12-28', strict=True)


if __name__ == '__main__':
    unittest.main()
