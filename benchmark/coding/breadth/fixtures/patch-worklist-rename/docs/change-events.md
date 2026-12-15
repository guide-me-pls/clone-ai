Include only paths starting with src/. A rename contributes from then path, each filtered independently. All other events contribute path. Return unique paths retaining first occurrence. Implement the path predicate in change-scope.mjs.

A change record contains `kind` and `path`. A rename record uses `kind: "rename"` and also contains `from`.
