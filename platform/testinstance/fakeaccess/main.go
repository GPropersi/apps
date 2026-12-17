// Command fakeaccess is a test double for Cloudflare Access: a fake team's certs document served over TLS from its own
// throwaway CA, and short-lived signed Access JWTs minted on demand. It is the one shared copy used by the platform's
// test instance (sidecar plus mint) and by the app templates' test_image.sh (standalone). The binary uses the standard
// library only.
//
// Subcommands:
//
//	init -team <host> -out <dir>                       write the CA, leaf, JWKS and signing key
//	serve -dir <dir> [-addr :443]                      serve /cdn-cgi/access/certs over TLS
//	mint -team <host> -aud <64hex> -email <addr> -ttl <secs>   sign one JWT with the PEM key read from stdin
//	standalone -team <host> -aud <aud> -email <addr> -out <dir>  init + serve in one process (template tests)
package main

import (
	"fmt"
	"os"
)

const usage = "usage: fakeaccess init|serve|mint|standalone [flags]"

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func fail(stderr *os.File, err error) int {
	fmt.Fprintf(stderr, "fakeaccess: %v\n", err)
	return 1
}

func run(args []string, stdin *os.File, stdout, stderr *os.File) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, usage)
		return 2
	}
	var err error
	switch args[0] {
	case "init":
		err = cmdInit(args[1:])
	case "serve":
		err = cmdServe(args[1:])
	case "mint":
		err = cmdMint(args[1:], stdin, stdout)
	case "standalone":
		err = cmdStandalone(args[1:], stdout)
	default:
		fmt.Fprintln(stderr, usage)
		return 2
	}
	if err != nil {
		return fail(stderr, err)
	}
	return 0
}
