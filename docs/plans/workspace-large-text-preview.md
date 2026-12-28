# Paged workspace text preview

1. Test the existing workspace read and shared preview component: full editing at 1 MiB, read-only pages above it; Unicode/CRLF boundaries, tail, rejection and stale responses.
2. Add an opt-in page cursor to WORKSPACE_FILES_READ. Authorize each request as before. Read one bounded range from one opened file; reject changed files instead of mixing versions. Save stays unchanged.
3. Render only the current page as plain text with navigation, byte range and copy. Run targeted and adjacent tests plus Main/Preload/Renderer typechecks before independent review.
