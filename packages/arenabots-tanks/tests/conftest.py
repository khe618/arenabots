def pytest_configure(config):
    config.addinivalue_line("markers", "perf: CPU-cost checks (run by default)")
    config.addinivalue_line("markers", "slow: real-subprocess match series, tens of seconds "
                                       "(run by default; deselect with -m 'not slow')")
