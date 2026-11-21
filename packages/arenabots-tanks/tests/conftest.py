def pytest_configure(config):
    config.addinivalue_line("markers", "perf: CPU-cost checks (run by default)")
