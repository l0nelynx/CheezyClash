//go:build tools

// Desktop builds the Mihomo command from this module (desktop/scripts/build-core.mjs).
// Keep its CLI-only dependencies in go.mod and go.sum when running go mod tidy.
package tools

import _ "github.com/metacubex/mihomo"
