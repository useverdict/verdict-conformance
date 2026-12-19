package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
)

func main() {
	stdio := flag.Bool("stdio", false, "run persistent NDJSON Level 1 conformance worker over stdin/stdout")
	aotBatch := flag.Bool("aot-batch", false, "compile and evaluate a batch of NDJSON WorkerRequests via verdict-gen AOT")
	aotMode := flag.String("aot-mode", "both", "verdict-gen AOT sql_variants mode: specialized, shared, or both")
	dsn := flag.String("dsn", "", "PostgreSQL connection URL (defaults to VERDICT_TEST_POSTGRES_URL or local postgres)")
	flag.Parse()

	if *stdio == *aotBatch {
		fmt.Fprintln(os.Stderr, "Usage: verdict-conformance-go (--stdio | --aot-batch [--aot-mode specialized|shared|both]) [--dsn URL]")
		os.Exit(2)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	resolvedDSN := *dsn
	if resolvedDSN == "" {
		resolvedDSN = defaultPostgresURL()
	}

	if *stdio {
		worker, err := NewWorker(ctx, resolvedDSN)
		if err != nil {
			fmt.Fprintf(os.Stderr, "go worker init failed: %v\n", err)
			os.Exit(1)
		}
		runErr := ServeStdio(ctx, worker, os.Stdin, os.Stdout)
		cleanupCtx := context.Background()
		closeErr := worker.Close(cleanupCtx)
		if err := errors.Join(runErr, closeErr); err != nil {
			fmt.Fprintf(os.Stderr, "go worker error: %v\n", err)
			os.Exit(1)
		}
		return
	}

	modes, err := parseAOTModes(*aotMode)
	if err != nil {
		fmt.Fprintf(os.Stderr, "invalid --aot-mode: %v\n", err)
		os.Exit(2)
	}
	requests, err := readNDJSONRequests(os.Stdin)
	if err != nil {
		fmt.Fprintf(os.Stderr, "read AOT batch requests: %v\n", err)
		os.Exit(1)
	}
	results, err := EvaluateAOTBatch(ctx, resolvedDSN, requests, modes)
	if err != nil {
		fmt.Fprintf(os.Stderr, "AOT batch failed: %v\n", err)
		os.Exit(1)
	}
	enc := json.NewEncoder(os.Stdout)
	if err := enc.Encode(results); err != nil {
		fmt.Fprintf(os.Stderr, "encode AOT batch output: %v\n", err)
		os.Exit(1)
	}
}

func parseAOTModes(mode string) ([]string, error) {
	switch mode {
	case "specialized":
		return []string{"specialized"}, nil
	case "shared":
		return []string{"shared"}, nil
	case "both":
		return []string{"specialized", "shared"}, nil
	default:
		return nil, fmt.Errorf("expected specialized, shared, or both; got %q", mode)
	}
}

func readNDJSONRequests(in io.Reader) ([]WorkerRequest, error) {
	reader := bufio.NewReader(in)
	var requests []WorkerRequest
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := strings.TrimSpace(string(line))
			if trimmed != "" {
				var req WorkerRequest
				if unmarshalErr := json.Unmarshal([]byte(trimmed), &req); unmarshalErr != nil {
					return nil, unmarshalErr
				}
				requests = append(requests, req)
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				return requests, nil
			}
			return nil, err
		}
	}
}
