Return {state, canRetry, message}.
- A null response returns idle, false, empty message.
- ok=true returns saved and false, with the response message or "Saved".
- ok=false returns error. Only retryable=true enables Retry. Use the response message or "Save failed".
