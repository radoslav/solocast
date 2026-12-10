//go:build nolibopusfile

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"

	"io.github.radoslav/solocast/shared"
)

type options struct {
	host      string
	port      int
	file      string
	codec     shared.CodecName
	authToken string
	volume    *int
}

func main() {
	opts, err := parseArgs(os.Args[1:])
	if err != nil {
		fmt.Fprintf(os.Stderr, "solocast: %s\n", err.Error())
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	exit := runClient(ctx, RunOptions{
		Host: opts.host, Port: opts.port, File: opts.file, Codec: opts.codec,
		AuthToken: opts.authToken, Volume: opts.volume,
	})
	if exit.Error != nil && ctx.Err() == nil {
		fmt.Fprintf(os.Stderr, "solocast: %s\n", formatClientError(exit.Error))
	}
	if ctx.Err() != nil && exit.Code == 1 && errors.Is(exit.Error, context.Canceled) {
		os.Exit(0)
	}
	os.Exit(exit.Code)
}

func formatClientError(err error) string {
	text := shared.MessageOf(err, "failed")
	var sig *shared.SignalError
	if errors.As(err, &sig) && (sig.Code != "" || sig.Profile != "") {
		if sig.Profile != "" {
			return fmt.Sprintf("%s [%s %s]", text, sig.Code, sig.Profile)
		}
		if sig.Code != "" && sig.Code != text {
			return fmt.Sprintf("%s [%s]", text, sig.Code)
		}
	}
	return text
}

func parseArgs(args []string) (options, error) {
	opts := options{
		host:      envOr("NS_HOST", shared.DefaultHost),
		port:      shared.DefaultPort,
		file:      os.Getenv("NS_FILE"),
		codec:     shared.CodecOpus,
		authToken: os.Getenv("NS_AUTH_TOKEN"),
	}
	if raw := os.Getenv("NS_PORT"); raw != "" {
		port, err := shared.ParsePort(raw, shared.DefaultPort)
		if err != nil {
			return options{}, err
		}
		opts.port = port
	}
	if raw := os.Getenv("NS_CODEC"); raw != "" {
		codec, err := parseCodec(raw)
		if err != nil {
			return options{}, err
		}
		opts.codec = codec
	}
	var positional []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch {
		case arg == "--host":
			value, err := takeValue(args, &i, arg)
			if err != nil {
				return options{}, err
			}
			opts.host = value
		case strings.HasPrefix(arg, "--host="):
			opts.host = strings.TrimPrefix(arg, "--host=")
		case arg == "--port":
			value, err := takeValue(args, &i, arg)
			if err != nil {
				return options{}, err
			}
			port, err := shared.ParsePort(value, 0)
			if err != nil {
				return options{}, err
			}
			opts.port = port
		case strings.HasPrefix(arg, "--port="):
			port, err := shared.ParsePort(strings.TrimPrefix(arg, "--port="), 0)
			if err != nil {
				return options{}, err
			}
			opts.port = port
		case arg == "--file" || arg == "-f":
			value, err := takeValue(args, &i, arg)
			if err != nil {
				return options{}, err
			}
			opts.file = value
		case strings.HasPrefix(arg, "--file="):
			opts.file = strings.TrimPrefix(arg, "--file=")
		case arg == "--codec":
			value, err := takeValue(args, &i, arg)
			if err != nil {
				return options{}, err
			}
			codec, err := parseCodec(value)
			if err != nil {
				return options{}, err
			}
			opts.codec = codec
		case strings.HasPrefix(arg, "--codec="):
			codec, err := parseCodec(strings.TrimPrefix(arg, "--codec="))
			if err != nil {
				return options{}, err
			}
			opts.codec = codec
		case arg == "--auth-token":
			value, err := takeValue(args, &i, arg)
			if err != nil {
				return options{}, err
			}
			opts.authToken = value
		case strings.HasPrefix(arg, "--auth-token="):
			opts.authToken = strings.TrimPrefix(arg, "--auth-token=")
		case arg == "--volume":
			value, err := takeValue(args, &i, arg)
			if err != nil {
				return options{}, err
			}
			level, err := parseVolume(value)
			if err != nil {
				return options{}, err
			}
			opts.volume = &level
		case strings.HasPrefix(arg, "--volume="):
			level, err := parseVolume(strings.TrimPrefix(arg, "--volume="))
			if err != nil {
				return options{}, err
			}
			opts.volume = &level
		case strings.HasPrefix(arg, "-"):
			return options{}, fmt.Errorf("unknown flag %s", arg)
		default:
			positional = append(positional, arg)
		}
	}
	if len(positional) > 1 {
		return options{}, errors.New("too many arguments")
	}
	if len(positional) == 1 && !strings.HasPrefix(positional[0], "-") {
		opts.host = positional[0]
		if host, ok := hostFromArgs(args); ok {
			opts.host = host
		}
	}
	if opts.authToken != "" && len(opts.authToken) > 256 {
		return options{}, errors.New("invalid token")
	}
	return opts, nil
}

func hostFromArgs(args []string) (string, bool) {
	for i := 0; i < len(args); i++ {
		if args[i] == "--host" && i+1 < len(args) {
			return args[i+1], true
		}
		if value, ok := strings.CutPrefix(args[i], "--host="); ok {
			return value, true
		}
	}
	return "", false
}

func takeValue(args []string, i *int, flag string) (string, error) {
	*i++
	if *i >= len(args) {
		return "", fmt.Errorf("missing value for %s", flag)
	}
	return args[*i], nil
}

func parseVolume(value string) (int, error) {
	level, err := strconv.Atoi(value)
	if err != nil || level < 0 || level > shared.MaxVolume {
		return 0, errors.New("invalid volume")
	}
	return level, nil
}

func parseCodec(value string) (shared.CodecName, error) {
	switch shared.CodecName(value) {
	case shared.CodecOpus, shared.CodecFLAC:
		return shared.CodecName(value), nil
	default:
		return "", errors.New("invalid codec")
	}
}

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}
