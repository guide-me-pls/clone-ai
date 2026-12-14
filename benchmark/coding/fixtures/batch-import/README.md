# Batch import

`importRows(rows)` accepts a list of JSON objects. Each row has a `key` string
and an `amount` string. Empty keys after trimming, missing fields, non-string
fields and invalid amounts produce `{index, reason: "invalid"}`. Successful
rows are returned as `{key, amount}` with a normalized key and numeric amount.
