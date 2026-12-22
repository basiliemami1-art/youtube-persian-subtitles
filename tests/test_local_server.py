"""Offline regression tests: python -m unittest discover -s tests -p 'test_*.py'."""
import json
from pathlib import Path
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import urllib.request
import urllib.error

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'local-server'))
import server


def fake_engine():
    engine = server.Translator()
    engine._ready = True
    engine._src_sp = SimpleNamespace(encode=lambda text, **kw: [text])
    engine._tgt_sp = SimpleNamespace(decode=lambda tokens: ' '.join(tokens))
    engine._translator = Mock()
    engine._translator.translate_batch.side_effect = lambda tokens, **kw: [
        SimpleNamespace(hypotheses=[['متن', 'فارسی']], scores=[-.8]) for _ in tokens]
    return engine


class TranslationTests(unittest.TestCase):
    def test_normalizer_preserves_technical_identifiers_and_localizes_prose_numbers(self):
        text = server.normalize_persian('Python 3.12 روی پورت 8080 و https://x.test/v2 اجرا شد')
        self.assertIn('Python 3.12', text)
        self.assertIn('https://x.test/v2', text)
        self.assertIn('۸۰۸۰', text)

    def test_scores_are_not_normalized_twice(self):
        engine = fake_engine()
        self.assertEqual(engine.translate(['one'])[0]['confidence'], -.8)

    def test_duplicates_empty_slots_and_cache_preserve_alignment(self):
        engine = fake_engine()
        result = engine.translate(['one', '', 'one', 'two'])
        self.assertEqual(len(engine._translator.translate_batch.call_args.args[0]), 2)
        self.assertEqual(result[0], result[2])
        self.assertTrue(result[1]['empty'])
        result[0]['text'] = 'mutated'
        self.assertEqual(engine.translate(['one'])[0]['text'], 'متن فارسی')
        self.assertEqual(engine._translator.translate_batch.call_count, 1)

    def test_cache_respects_beam_and_normalization(self):
        engine = fake_engine()
        engine.translate(['one'])
        engine.translate(['one'], beam_size=2)
        engine.translate(['one'], normalize=False)
        self.assertEqual(engine._translator.translate_batch.call_count, 3)

    def test_cache_is_bounded(self):
        engine = fake_engine()
        with patch.object(server, 'TRANSLATION_CACHE_SIZE', 2):
            self.assertEqual(len(engine.translate(['a', 'b', 'c'])), 3)
            self.assertEqual(len(engine._cache), 2)

    def test_long_input_is_rejected_instead_of_silently_cut(self):
        engine = fake_engine()
        with self.assertRaises(ValueError):
            engine.translate(['x' * (server.MAX_CHARS_PER_LINE + 1)])
        engine._translator.translate_batch.assert_not_called()

    def test_truncated_output_is_marked_and_not_cached(self):
        engine = fake_engine()
        engine._translator.translate_batch.side_effect = lambda *a, **kw: [
            SimpleNamespace(hypotheses=[['متن'] * 512], scores=[-.5])]
        self.assertTrue(engine.translate(['one'])[0]['truncated'])
        self.assertEqual(len(engine._cache), 0)

    def test_loading_is_single_flight_and_errors_are_visible(self):
        engine = server.Translator()
        entered, release = threading.Event(), threading.Event()
        def load():
            entered.set()
            release.wait(2)
            raise RuntimeError('download failed')
        engine.load = Mock(side_effect=load)
        with self.assertLogs('quickmt', level='ERROR'):
            engine.start_loading()
            self.assertTrue(entered.wait(1))
            engine.start_loading()
            release.set()
            for thread in threading.enumerate():
                if thread.name == 'model-loader':
                    thread.join(2)
        self.assertEqual(engine.load.call_count, 1)
        self.assertFalse(engine.loading)
        self.assertIn('download failed', engine.load_error)


class HttpTests(unittest.TestCase):
    def setUp(self):
        self.engine = fake_engine()
        self.patch = patch.object(server, 'ENGINE', self.engine)
        self.patch.start()
        self.httpd = server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.base = 'http://127.0.0.1:' + str(self.httpd.server_port)

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join()
        self.patch.stop()

    def post(self, data):
        request = urllib.request.Request(self.base + '/translate', json.dumps(data).encode(),
                                         {'Content-Type': 'application/json'})
        try:
            response = urllib.request.urlopen(request, timeout=2)
        except urllib.error.HTTPError as exc:
            response = exc
        with response:
            return response.status, json.load(response)

    def test_non_object_json_is_a_client_error(self):
        self.assertEqual(self.post([])[0], 400)
        self.assertEqual(self.post(None)[0], 400)

    def test_cold_model_acknowledges_without_blocking_health(self):
        self.engine._ready = False
        self.engine.start_loading = Mock()
        status, body = self.post({'lines': ['hello']})
        self.assertEqual(status, 202)
        self.assertTrue(body['loading'])
        self.engine.start_loading.assert_called_once()
        with urllib.request.urlopen(self.base + '/health', timeout=2) as response:
            self.assertFalse(json.load(response)['ready'])

    def test_valid_translation_identifies_score_protocol(self):
        status, body = self.post({'lines': ['hello', '']})
        self.assertEqual(status, 200)
        self.assertEqual(body['confidenceScale'], 'ct2-length-normalized-v1')
        self.assertEqual(len(body['translations']), 2)


if __name__ == '__main__':
    unittest.main()
