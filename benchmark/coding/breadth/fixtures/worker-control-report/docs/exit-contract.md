Return { status, output, retryable }. Cancelled wins even with successful exit or timeout, and cannot retry. Otherwise a timeout is retryable. Otherwise a zero exit is passed and cannot retry. Other exits are failed and can retry.

The status vocabulary is `cancelled`, `timeout`, `passed` and `failed`.
