//go:build nolibopusfile

package main

import "context"

func runClient(ctx context.Context, options RunOptions) ClientExit {
	return NewClientRunner(options).Run(ctx)
}
