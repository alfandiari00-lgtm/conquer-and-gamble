# UI foundation

`tokens.css` is the design-token source for the atlas desk redesign. It currently provides legacy custom-property aliases to ease incremental migration. `client/src/theme.css` imports it and `atlas.css`; use the latter for layout and component rules rather than duplicating token values.
