"""Constants the page templates share (go-htmx `views/layout.templ`)."""

# The content of the htmx-config meta tag: eval, script tags and indicator styles off, no history cache (a snapshot could
# hold a one-time secret), same-origin requests only, and the response-handling table that decides which statuses swap and
# which are errors (app.js and test_views_layout.py pin it). Equal to go-htmx's `HTMXConfig`, character for character.
HTMX_CONFIG = (
    '{"includeIndicatorStyles":false,"allowEval":false,"allowScriptTags":false,"selfRequestsOnly":true,'
    '"historyCacheSize":0,"refreshOnHistoryMiss":true,"responseHandling":[{"code":"204","swap":false},'
    '{"code":"2..","swap":true},{"code":"40[13]","swap":false,"error":true},{"code":"41[35]","swap":false,"error":true},'
    '{"code":"4..","swap":true,"error":false},{"code":"500","swap":true,"error":false},'
    '{"code":"...","swap":false,"error":true}]}'
)
