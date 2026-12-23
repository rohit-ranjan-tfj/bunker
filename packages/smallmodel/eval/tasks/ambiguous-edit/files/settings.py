"""Transfer settings."""


class Download:
    retries = 3
    timeout = 10
    chunk = 4096


class Upload:
    retries = 3
    timeout = 10
    chunk = 1024
