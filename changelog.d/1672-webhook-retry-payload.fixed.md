Retrying a webhook delivery that has no stored payload is now refused, keeping the failed row and its error text instead of reporting a successful replay that sent nothing.
