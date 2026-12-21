package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"useverdict.dev/go/verdict/sqlgen"
)

func TestCompareGroundValuesCanonicalOrder(t *testing.T) {
	t.Parallel()

	ordered := []GroundValue{
		{Kind: "bool", Value: false},
		{Kind: "bool", Value: true},
		{Kind: "int", Value: "-9223372036854775808"},
		{Kind: "int", Value: "-10"},
		{Kind: "int", Value: "-2"},
		{Kind: "int", Value: "0"},
		{Kind: "int", Value: "2"},
		{Kind: "int", Value: "10"},
		{Kind: "int", Value: "9223372036854775807"},
		{Kind: "timestamptz", EpochMicros: "-1", ISO: "1969-12-31T23:59:59.999999Z"},
		{Kind: "timestamptz", EpochMicros: "0", ISO: "1970-01-01T00:00:00Z"},
		{Kind: "string", Value: ""},
		{Kind: "string", Value: "A"},
		{Kind: "string", Value: "a"},
		{Kind: "string", Value: "café"},
		{Kind: "string", Value: "\uE000"},
		{Kind: "string", Value: "\U00010000"},
		{Kind: "identity", EntityType: "Document", ID: "a"},
		{Kind: "identity", EntityType: "Document", ID: "b"},
		{Kind: "identity", EntityType: "User", ID: "a"},
	}

	shuffled := slices.Clone(ordered)
	slices.Reverse(shuffled)
	slices.SortFunc(shuffled, CompareGroundValues)

	if !reflect.DeepEqual(shuffled, ordered) {
		t.Fatalf("canonical order mismatch:\ngot:  %#v\nwant: %#v", shuffled, ordered)
	}
}

func TestSynthesizeLevel1AndCapabilityGating(t *testing.T) {
	t.Parallel()

	t.Run("rejects timestamptz capability", func(t *testing.T) {
		_, err := SynthesizeLevel1(SemanticBundle{
			Version:      1,
			Seed:         "ts-cap",
			Level:        "deductive",
			Capabilities: []string{"core-deductive", "timestamptz"},
		})
		if err == nil || err.Code != "UNSUPPORTED_CAPABILITY" {
			t.Fatalf("expected UNSUPPORTED_CAPABILITY, got %#v", err)
		}
	})

	t.Run("rejects non-deductive level", func(t *testing.T) {
		_, err := SynthesizeLevel1(SemanticBundle{
			Version:      1,
			Seed:         "l2",
			Level:        "physical-sql",
			Capabilities: []string{"core-deductive", "core-mapped-pg"},
		})
		if err == nil || err.Code != "UNSUPPORTED_LEVEL" {
			t.Fatalf("expected UNSUPPORTED_LEVEL, got %#v", err)
		}
	})

	t.Run("synthesizes tables context union nullary gate and globals", func(t *testing.T) {
		bundle := SemanticBundle{
			Version:      1,
			Seed:         "synth",
			Level:        "deductive",
			Capabilities: []string{"core-deductive"},
			Declarations: Declarations{
				Entities: []string{"User", "Document"},
				Globals: []GlobalDecl{
					{Name: "g_0", TypeName: "bool"},
					{Name: "g_1", TypeName: "int"},
				},
				Predicates: []PredicateDecl{
					{Name: "direct", ArgTypes: []string{"User", "Document"}, Kind: "fact", AcceptContext: true},
					{Name: "attr", ArgTypes: []string{"Document", "int"}, Kind: "fact"},
					{Name: "gate", ArgTypes: []string{}, Kind: "fact", AcceptContext: true},
				},
			},
			Rules: Rules{
				Allows: []RuleAst{
					{
						ID: "ra_0",
						Head: RuleHead{
							Predicate: "allow",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u0", TypeName: "User"},
								{Kind: "const", Value: &GroundValue{Kind: "string", Value: "read"}},
								{Kind: "var", Name: "d0", TypeName: "Document"},
							},
						},
						Body: &ConditionAst{
							Kind: "and",
							Items: []ConditionAst{
								{Kind: "atom", Predicate: "direct", Terms: []RuleTerm{
									{Kind: "var", Name: "u0", TypeName: "User"},
									{Kind: "var", Name: "d0", TypeName: "Document"},
								}},
								{Kind: "atom", Predicate: "gate", Terms: nil},
							},
						},
					},
				},
			},
		}

		synth, err := SynthesizeLevel1(bundle)
		if err != nil {
			t.Fatalf("SynthesizeLevel1 unexpected error: %#v", err)
		}
		for _, want := range []string{
			`@database("postgres")`,
			`declare $g_0: boolean;`,
			`declare $g_1: int;`,
			`@table("t_direct", c0: "text", c1: "text")`,
			`declare direct(User, Document);`,
			`@context`,
			`@table("t_attr", c0: "text", c1: "bigint")`,
			`declare attr(Document, int);`,
			`@table("t_gate", present: "boolean")`,
			`declare gate();`,
		} {
			if !strings.Contains(synth.PolicyVd, want) {
				t.Errorf("policy missing %q:\n%s", want, synth.PolicyVd)
			}
		}
	})
}

func TestStdioWireAndSchemaCleanup(t *testing.T) {
	ctx := context.Background()
	dsn := testPostgresURL()

	worker, err := NewWorker(ctx, dsn)
	if err != nil {
		t.Fatalf("NewWorker failed: %v", err)
	}
	schema := worker.Schema()
	if !strings.HasPrefix(schema, "fuzz_go_") {
		t.Fatalf("unexpected scratch schema name: %q", schema)
	}

	// Verify unsupported capability (timestamptz, mutual recursion, core-mapped-sqlite), unsupported level, invalid JSON, and a valid seed over stdio.
	seeds, mutualSeed := generateOracleLevel1Seeds(t, "stdio-wire", 1)
	reqs := []string{
		mustJSON(t, WorkerRequest{ID: "valid-1", Bundle: seeds[0].Bundle}),
		mustJSON(t, WorkerRequest{ID: "ts-1", Bundle: SemanticBundle{Version: 1, Seed: "ts", Level: "deductive", Capabilities: []string{"core-deductive", "timestamptz"}}}),
		mustJSON(t, WorkerRequest{ID: "mut-1", Bundle: mutualSeed.Bundle}),
		mustJSON(t, WorkerRequest{ID: "l2-sqlite", Bundle: SemanticBundle{Version: 1, Seed: "l2-sqlite", Level: "physical-sql", Capabilities: []string{"core-deductive", "core-mapped-sqlite"}}}),
		mustJSON(t, WorkerRequest{ID: "unk-1", Bundle: SemanticBundle{Version: 1, Seed: "unk", Level: "unknown-level", Capabilities: []string{"core-deductive"}}}),
		"{not-json",
	}

	var out bytes.Buffer
	in := strings.NewReader(strings.Join(reqs, "\n") + "\n")
	if err := ServeStdio(ctx, worker, in, &out); err != nil {
		t.Fatalf("ServeStdio failed: %v", err)
	}

	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 6 {
		t.Fatalf("expected 6 NDJSON response lines, got %d:\n%s", len(lines), out.String())
	}

	var r0, r1, r2, r3, r4, r5 WorkerResponse
	for i, dst := range []*WorkerResponse{&r0, &r1, &r2, &r3, &r4, &r5} {
		if err := json.Unmarshal([]byte(lines[i]), dst); err != nil {
			t.Fatalf("unmarshal response %d: %v\nline=%s", i, err, lines[i])
		}
	}

	if !r0.OK || r0.ID != "valid-1" {
		t.Fatalf("expected valid-1 ok=true, got id=%q ok=%t err=%+v", r0.ID, r0.OK, r0.Error)
	}
	if diff := diffRequestResults("go-stdio", r0.Requests, "oracle", seeds[0].Expected); diff != "" {
		t.Fatalf("stdio seed mismatch: %s", diff)
	}
	if r1.OK || r1.ID != "ts-1" || r1.Error == nil || r1.Error.Code != "UNSUPPORTED_CAPABILITY" {
		t.Fatalf("expected ts-1 UNSUPPORTED_CAPABILITY, got %#v", r1)
	}
	if r2.OK || r2.ID != "mut-1" || r2.Error == nil || r2.Error.Code != "UNSUPPORTED_CAPABILITY" || !strings.Contains(r2.Error.Message, "mutually recursive") {
		t.Fatalf("expected mut-1 UNSUPPORTED_CAPABILITY (mutually recursive), got %#v", r2)
	}
	if r3.OK || r3.ID != "l2-sqlite" || r3.Error == nil || r3.Error.Code != "UNSUPPORTED_CAPABILITY" {
		t.Fatalf("expected l2-sqlite UNSUPPORTED_CAPABILITY, got %#v", r3)
	}
	if r4.OK || r4.ID != "unk-1" || r4.Error == nil || r4.Error.Code != "UNSUPPORTED_LEVEL" {
		t.Fatalf("expected unk-1 UNSUPPORTED_LEVEL, got %#v", r4)
	}
	if r5.OK || r5.Error == nil || r5.Error.Code != "INVALID_JSON" {
		t.Fatalf("expected invalid JSON response INVALID_JSON, got %#v", r5)
	}

	if err := worker.Close(ctx); err != nil {
		t.Fatalf("worker.Close failed: %v", err)
	}

	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("verify cleanup connect: %v", err)
	}
	defer conn.Close(ctx)
	var exists bool
	if err := conn.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = $1)", schema).Scan(&exists); err != nil {
		t.Fatalf("verify cleanup query: %v", err)
	}
	if exists {
		t.Fatalf("scratch schema %q was not dropped on Close", schema)
	}
}

func TestAOTFilterOrderAndDuplicatePreservation(t *testing.T) {
	t.Run("single resource passes FilterIDs slice through verbatim", func(t *testing.T) {
		candidates := []GroundValue{
			{Kind: "identity", EntityType: "Document", ID: "z"},
			{Kind: "identity", EntityType: "User", ID: "a"},
			{Kind: "identity", EntityType: "Document", ID: "a"},
			{Kind: "identity", EntityType: "Document", ID: "z"},
		}
		// Simulate an out-of-order / extra-duplicate FilterIDs return to confirm
		// mergeAOTFilterResults does NOT mask it by re-walking candidates.
		rawKept := []string{"a", "z", "z", "z"}
		got, err := mergeAOTFilterResults(candidates, []string{"Document"}, map[string][]string{"Document": rawKept})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		want := []GroundValue{
			{Kind: "identity", EntityType: "Document", ID: "a"},
			{Kind: "identity", EntityType: "Document", ID: "z"},
			{Kind: "identity", EntityType: "Document", ID: "z"},
			{Kind: "identity", EntityType: "Document", ID: "z"},
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("single-resource pass-through mismatch:\ngot:  %#v\nwant: %#v", got, want)
		}
	})

	t.Run("multiple resources consume heads in order and reject unconsumed tail", func(t *testing.T) {
		candidates := []GroundValue{
			{Kind: "identity", EntityType: "Document", ID: "b"},
			{Kind: "identity", EntityType: "Folder", ID: "f2"},
			{Kind: "identity", EntityType: "Document", ID: "a"},
			{Kind: "identity", EntityType: "Document", ID: "b"},
			{Kind: "identity", EntityType: "Folder", ID: "f1"},
			{Kind: "identity", EntityType: "Folder", ID: "f2"},
		}
		got, err := mergeAOTFilterResults(
			candidates,
			[]string{"Document", "Folder"},
			map[string][]string{
				"Document": {"b", "b"},
				"Folder":   {"f2", "f2"},
			},
		)
		if err != nil {
			t.Fatalf("unexpected error on valid multi-resource kept slices: %v", err)
		}
		want := []GroundValue{
			{Kind: "identity", EntityType: "Document", ID: "b"},
			{Kind: "identity", EntityType: "Folder", ID: "f2"},
			{Kind: "identity", EntityType: "Document", ID: "b"},
			{Kind: "identity", EntityType: "Folder", ID: "f2"},
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("multi-resource merge mismatch:\ngot:  %#v\nwant: %#v", got, want)
		}

		// Reordered kept slice (["a", "b", "b"] is not a subsequence of ["b", "a", "b"])
		// must leave an unconsumed tail and fail explicitly.
		if _, err := mergeAOTFilterResults(
			candidates,
			[]string{"Document", "Folder"},
			map[string][]string{
				"Document": {"a", "b", "b"},
				"Folder":   {"f2"},
			},
		); err == nil {
			t.Fatalf("expected error for reordered multi-resource FilterIDs slice, got nil")
		}

		// Extra duplicate in kept slice must also leave an unconsumed tail and fail explicitly.
		if _, err := mergeAOTFilterResults(
			candidates,
			[]string{"Document", "Folder"},
			map[string][]string{
				"Document": {"b", "b", "b"},
				"Folder":   {"f2"},
			},
		); err == nil {
			t.Fatalf("expected error for extra duplicate in multi-resource FilterIDs slice, got nil")
		}
	})

	t.Run("live postgres Dynamic and AOT filter order duplicates and deny sql.exists", func(t *testing.T) {
		ctx := context.Background()
		dsn := testPostgresURL()

		actor := GroundValue{Kind: "identity", EntityType: "User", ID: "alice"}
		docZ := GroundValue{Kind: "identity", EntityType: "Document", ID: "z"}
		docA := GroundValue{Kind: "identity", EntityType: "Document", ID: "a"}
		docDenied := GroundValue{Kind: "identity", EntityType: "Document", ID: "denied"}
		crossUser := GroundValue{Kind: "identity", EntityType: "User", ID: "a"}

		bundle := SemanticBundle{
			Version:      1,
			Seed:         "aot-filter-order-dup-deny",
			Level:        "deductive",
			Capabilities: []string{"core-deductive"},
			Declarations: Declarations{
				Entities: []string{"User", "Document"},
				Predicates: []PredicateDecl{
					{Name: "direct", ArgTypes: []string{"User", "Document"}, Kind: "fact"},
					{Name: "revoked", ArgTypes: []string{"User", "Document"}, Kind: "fact"},
				},
			},
			Rules: Rules{
				Allows: []RuleAst{
					{
						ID: "ra_0",
						Head: RuleHead{
							Predicate: "allow",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "const", Value: &GroundValue{Kind: "string", Value: "read"}},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
						Body: &ConditionAst{
							Kind:      "atom",
							Predicate: "direct",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
					},
				},
				Denies: []RuleAst{
					{
						ID: "rd_0",
						Head: RuleHead{
							Predicate: "deny",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "const", Value: &GroundValue{Kind: "string", Value: "read"}},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
						Body: &ConditionAst{
							Kind:      "atom",
							Predicate: "revoked",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
					},
				},
			},
			GroundFacts: []GroundFact{
				{Predicate: "direct", Terms: []GroundValue{actor, docZ}},
				{Predicate: "direct", Terms: []GroundValue{actor, docA}},
				{Predicate: "direct", Terms: []GroundValue{actor, docDenied}},
				{Predicate: "revoked", Terms: []GroundValue{actor, docDenied}},
			},
			Requests: []BundleRequest{
				{
					ID: "req_0",
					Operations: []BundleOperation{
						{
							ID:         "filt_order_dups",
							Kind:       "filter",
							Actor:      &actor,
							Action:     "read",
							Candidates: []GroundValue{docZ, docDenied, crossUser, docA, docZ, docA},
						},
						{
							ID:              "sqle_set_deny",
							Kind:            "sql.exists",
							Correlated:      false,
							Actor:           &actor,
							Action:          "read",
							CandidateDomain: []GroundValue{docZ, docDenied, crossUser, docA, docZ},
						},
						{
							ID:              "sqle_corr_deny",
							Kind:            "sql.exists",
							Correlated:      true,
							Actor:           &actor,
							Action:          "read",
							CandidateDomain: []GroundValue{docZ, docDenied, crossUser, docA, docZ},
						},
					},
				},
			},
		}

		want := []RequestResult{
			{
				ID: "req_0",
				Operations: []OperationOutput{
					{ID: "filt_order_dups", Result: valuesResult([]GroundValue{docZ, docA, docZ, docA})},
					{ID: "sqle_set_deny", Result: valuesResult([]GroundValue{docA, docZ})},
					{ID: "sqle_corr_deny", Result: valuesResult([]GroundValue{docA, docZ})},
				},
			},
		}

		worker, err := NewWorker(ctx, dsn)
		if err != nil {
			t.Fatalf("NewWorker failed: %v", err)
		}
		defer worker.Close(ctx)

		dynGot, wErr := worker.EvaluateBundle(ctx, bundle)
		if wErr != nil {
			t.Fatalf("Dynamic pgx failed: %#v", wErr)
		}
		if diff := diffRequestResults("dynamic-pgx", dynGot, "expected", want); diff != "" {
			t.Fatalf("Dynamic pgx mismatch: %s", diff)
		}

		aotRuns, err := EvaluateAOTBatch(ctx, dsn, []WorkerRequest{{ID: "filter-reg", Bundle: bundle}}, []string{"specialized", "shared"})
		if err != nil {
			t.Fatalf("EvaluateAOTBatch failed: %v", err)
		}
		for _, run := range aotRuns {
			if len(run.Responses) != 1 || !run.Responses[0].OK {
				t.Fatalf("AOT mode %s failed: %#v", run.Mode, run.Responses)
			}
			if diff := diffRequestResults("aot-"+run.Mode, run.Responses[0].Requests, "expected", want); diff != "" {
				t.Fatalf("AOT %s mismatch: %s", run.Mode, diff)
			}
		}
	})
}

func TestLevel1ParityDynamicAndBatchedAOT(t *testing.T) {
	ctx := context.Background()
	dsn := testPostgresURL()

	const targetSeeds = 60
	seeds, mutualSeed := generateOracleLevel1Seeds(t, "go-l1-parity", targetSeeds)
	if len(seeds) < 50 {
		t.Fatalf("expected at least 50 generated Level 1 seeds, got %d", len(seeds))
	}

	// 1. Dynamic pgx parity across all 60 seeds on one persistent worker.
	worker, err := NewWorker(ctx, dsn)
	if err != nil {
		t.Fatalf("NewWorker failed: %v", err)
	}
	defer func() {
		if closeErr := worker.Close(ctx); closeErr != nil {
			t.Errorf("worker.Close failed: %v", closeErr)
		}
	}()

	dynamicResults := make([][]RequestResult, len(seeds))
	batchRequests := make([]WorkerRequest, len(seeds)+1)
	for i, s := range seeds {
		got, wErr := worker.EvaluateBundle(ctx, s.Bundle)
		if wErr != nil {
			t.Fatalf("Dynamic pgx failed on seed %s: [%s] %s", s.Bundle.Seed, wErr.Code, wErr.Message)
		}
		if diff := diffRequestResults("dynamic-pgx", got, "oracle", s.Expected); diff != "" {
			t.Fatalf("Dynamic pgx vs oracle mismatch on seed %s:\n%s", s.Bundle.Seed, diff)
		}
		dynamicResults[i] = got
		batchRequests[i] = WorkerRequest{ID: fmt.Sprintf("seed-%d", i), Bundle: s.Bundle}
	}
	// Include one mutually-recursive seed in the AOT batch to verify clean per-item UNSUPPORTED_CAPABILITY gating.
	batchRequests[len(seeds)] = WorkerRequest{ID: "mutual-unsupported", Bundle: mutualSeed.Bundle}

	// 2. Batched verdict-gen AOT parity across BOTH specialized and shared modes in one module build.
	aotRuns, err := EvaluateAOTBatch(ctx, dsn, batchRequests, []string{"specialized", "shared"})
	if err != nil {
		t.Fatalf("EvaluateAOTBatch failed: %v", err)
	}
	if len(aotRuns) != 2 {
		t.Fatalf("expected 2 AOT mode runs, got %d", len(aotRuns))
	}
	for _, run := range aotRuns {
		if len(run.Responses) != len(batchRequests) {
			t.Fatalf("AOT mode %s returned %d responses, want %d", run.Mode, len(run.Responses), len(batchRequests))
		}
		for i := range seeds {
			resp := run.Responses[i]
			if !resp.OK {
				t.Fatalf("AOT mode %s failed on seed %s: %#v", run.Mode, seeds[i].Bundle.Seed, resp.Error)
			}
			if diff := diffRequestResults("aot-"+run.Mode, resp.Requests, "oracle", seeds[i].Expected); diff != "" {
				t.Fatalf("AOT %s vs oracle mismatch on seed %s:\n%s", run.Mode, seeds[i].Bundle.Seed, diff)
			}
			if diff := diffRequestResults("aot-"+run.Mode, resp.Requests, "dynamic-pgx", dynamicResults[i]); diff != "" {
				t.Fatalf("AOT %s vs dynamic-pgx mismatch on seed %s:\n%s", run.Mode, seeds[i].Bundle.Seed, diff)
			}
		}
		mutResp := run.Responses[len(seeds)]
		if mutResp.OK || mutResp.Error == nil || mutResp.Error.Code != "UNSUPPORTED_CAPABILITY" {
			t.Fatalf("AOT mode %s expected UNSUPPORTED_CAPABILITY for mutual recursion, got %#v", run.Mode, mutResp)
		}
	}
}

type oracleSeedFixture struct {
	Bundle   SemanticBundle  `json:"bundle"`
	Expected []RequestResult `json:"expected"`
}

func generateOracleLevel1Seeds(t *testing.T, prefix string, count int) ([]oracleSeedFixture, oracleSeedFixture) {
	t.Helper()
	repoRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	script := fmt.Sprintf(`
import { generateBundle } from "./harness/fuzzer/dist/index.js";
import { evaluateBundle } from "./packages/oracle/dist/index.js";

function hasMutualRecursion(bundle) {
  const referencesMutA = (condition) => {
    if (!condition) return false;
    if (condition.kind === "atom") return condition.predicate === "mut_a";
    if (condition.kind === "and" || condition.kind === "or") return condition.items.some(referencesMutA);
    return false;
  };
  return bundle.rules.helpers.some((r) => r.head.predicate === "mut_b" && referencesMutA(r.body));
}

const target = %d;
const prefix = %q;
const supported = [];
let mutual = null;
for (let i = 0; supported.length < target || mutual === null; i++) {
  const bundle = generateBundle({ seed: prefix + "-" + i, level: "deductive" });
  if (bundle.capabilities.includes("timestamptz")) continue;
  if (hasMutualRecursion(bundle)) {
    if (mutual === null) {
      mutual = { bundle, expected: evaluateBundle(bundle) };
    }
    continue;
  }
  if (supported.length < target) {
    supported.push({ bundle, expected: evaluateBundle(bundle) });
  }
}
process.stdout.write(JSON.stringify({ supported, mutual }));
`, count, prefix)

	cmd := exec.Command("node", "--input-type=module", "-e", script)
	cmd.Dir = repoRoot
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("generate oracle Level 1 seeds failed: %v\nstderr:\n%s", err, stderr.String())
	}
	var payload struct {
		Supported []oracleSeedFixture `json:"supported"`
		Mutual    oracleSeedFixture   `json:"mutual"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &payload); err != nil {
		t.Fatalf("decode oracle fixtures: %v", err)
	}
	return payload.Supported, payload.Mutual
}

func diffRequestResults(leftLabel string, left []RequestResult, rightLabel string, right []RequestResult, allowUnsupported ...bool) string {
	if len(left) != len(right) {
		return fmt.Sprintf("%s returned %d requests vs %s returned %d", leftLabel, len(left), rightLabel, len(right))
	}
	for r := range left {
		lr, rr := left[r], right[r]
		if lr.ID != rr.ID || len(lr.Operations) != len(rr.Operations) {
			return fmt.Sprintf("request %d shape mismatch between %s (%s/%d) and %s (%s/%d)",
				r, leftLabel, lr.ID, len(lr.Operations), rightLabel, rr.ID, len(rr.Operations))
		}
		for o := range lr.Operations {
			lo, ro := lr.Operations[o], rr.Operations[o]
			if lo.ID != ro.ID {
				return fmt.Sprintf("request=%s op %d id mismatch: %s=%s vs %s=%s", lr.ID, o, leftLabel, lo.ID, rightLabel, ro.ID)
			}
			if ro.Result.Kind == "unsupported" {
				return fmt.Sprintf("reference %s returned unsupported at request=%s op=%s", rightLabel, rr.ID, ro.ID)
			}
			if lo.Result.Kind == "unsupported" {
				if len(allowUnsupported) > 0 && allowUnsupported[0] && lo.Result.Reason != "" {
					continue
				}
				return fmt.Sprintf("unexpected unsupported from %s at request=%s op=%s", leftLabel, lr.ID, lo.ID)
			}
			lj, _ := json.Marshal(lo.Result)
			rj, _ := json.Marshal(ro.Result)
			if string(lj) != string(rj) {
				return fmt.Sprintf("request=%s op=%s mismatch:\n  %s: %s\n  %s: %s", lr.ID, lo.ID, leftLabel, lj, rightLabel, rj)
			}
		}
	}
	return ""
}

func testPostgresURL() string {
	if url := os.Getenv("VERDICT_TEST_POSTGRES_URL"); url != "" {
		return url
	}
	return defaultPostgresURL()
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal json: %v", err)
	}
	return string(b)
}

func TestLevel2CapabilityGatingAndPreparation(t *testing.T) {
	t.Parallel()

	t.Run("rejects core-mapped-sqlite", func(t *testing.T) {
		_, err := PrepareLevel2(SemanticBundle{
			Version:          1,
			Seed:             "l2-sqlite",
			Level:            "physical-sql",
			Capabilities:     []string{"core-deductive", "core-mapped-sqlite"},
			RenderedPolicyVd: "@database(\"sqlite\")\n",
		})
		if err == nil || err.Code != "UNSUPPORTED_CAPABILITY" {
			t.Fatalf("expected UNSUPPORTED_CAPABILITY for sqlite, got %#v", err)
		}
	})

	t.Run("rejects logical timestamptz declarations", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			bundle SemanticBundle
		}{
			{
				name: "global timestamptz",
				bundle: SemanticBundle{
					Version:          1,
					Seed:             "l2-ts-global",
					Level:            "physical-sql",
					Capabilities:     []string{"core-deductive", "core-mapped-pg", "timestamptz"},
					Declarations:     Declarations{Globals: []GlobalDecl{{Name: "now", TypeName: "timestamptz"}}},
					RenderedPolicyVd: "@database(\"postgres\")\ndeclare $now: timestamptz;\n",
				},
			},
			{
				name: "predicate timestamptz",
				bundle: SemanticBundle{
					Version:          1,
					Seed:             "l2-ts-pred",
					Level:            "physical-sql",
					Capabilities:     []string{"core-deductive", "core-mapped-pg"},
					RenderedPolicyVd: "@database(\"postgres\")\n@table(\"events\", ts: \"timestamptz\")\ndeclare ev(Document, timestamptz);\n",
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				_, err := PrepareLevel2(tc.bundle)
				if err == nil || err.Code != "UNSUPPORTED_CAPABILITY" {
					t.Fatalf("expected UNSUPPORTED_CAPABILITY, got %#v", err)
				}
			})
		}
	})

	t.Run("accepts mapped timestamptz:s and timestamptz:ms on logical int and builds DDL", func(t *testing.T) {
		bundle := SemanticBundle{
			Version:      1,
			Seed:         "l2-ts-mapped",
			Level:        "physical-sql",
			Capabilities: []string{"core-deductive", "core-mapped-pg", "timestamptz", "int64-full"},
			Declarations: Declarations{
				Entities: []string{"User", "Document"},
				Globals:  []GlobalDecl{{Name: "now", TypeName: "int"}},
				Predicates: []PredicateDecl{
					{Name: "ev_s", ArgTypes: []string{"Document", "int"}, Kind: "fact"},
					{Name: "ev_ms", ArgTypes: []string{"Document", "int"}, Kind: "fact"},
					{Name: "unused_derived", ArgTypes: []string{"User", "Document"}, Kind: "derived"},
				},
			},
			PhysicalTables: []PhysicalTable{
				{
					TableName: "events",
					Columns: []PhysicalColumn{
						{Name: "doc_id", SQLType: "uuid", Nullable: false},
						{Name: "label", SQLType: "text", Nullable: true},
						{Name: "tag", SQLType: "varchar", Nullable: false},
						{Name: "rank", SQLType: "integer", Nullable: true},
						{Name: "big", SQLType: "bigint", Nullable: false},
						{Name: "active", SQLType: "boolean", Nullable: true},
						{Name: "ts_sec", SQLType: "timestamptz:s", Nullable: true},
						{Name: "ts_ms", SQLType: "timestamptz:ms", Nullable: false},
					},
				},
			},
			RenderedPolicyVd: strings.Join([]string{
				`@database("postgres")`,
				`declare $now: int;`,
				`@table("events", doc_id: "uuid", ts_sec: "timestamptz:s") declare ev_s(Document, int);`,
				`@table("events", doc_id: "uuid", ts_ms: "timestamptz:ms") declare ev_ms(Document, int);`,
				`allow(u: User, "read", d: Document) if ev_s(d, s) and s >= $now;`,
			}, "\n") + "\n",
		}

		plan, wErr := PrepareLevel2(bundle)
		if wErr != nil {
			t.Fatalf("PrepareLevel2 unexpectedly failed: %#v", wErr)
		}
		if len(plan.DDL) != 2 {
			t.Fatalf("expected 2 DDL statements (events + t_empty_unused_derived), got %d: %v", len(plan.DDL), plan.DDL)
		}
		for _, want := range []string{
			`"doc_id" uuid NOT NULL`,
			`"label" text COLLATE "C"`,
			`"tag" varchar COLLATE "C" NOT NULL`,
			`"rank" integer`,
			`"big" bigint NOT NULL`,
			`"active" boolean`,
			`"ts_sec" timestamptz`,
			`"ts_ms" timestamptz NOT NULL`,
		} {
			if !strings.Contains(plan.DDL[0], want) {
				t.Errorf("DDL missing %q:\n%s", want, plan.DDL[0])
			}
		}
		if !strings.Contains(plan.PolicyVd, `declare unused_derived(User, Document);`) {
			t.Errorf("expected empty derived declaration in policy:\n%s", plan.PolicyVd)
		}
	})
}

func TestLevel2ParityPGXStdSQLInlineAndAOT(t *testing.T) {
	ctx := context.Background()
	dsn := testPostgresURL()

	const targetSeeds = 30
	seeds, sqliteSeed, tsSeed := generateOracleLevel2Seeds(t, "go-l2-parity", targetSeeds)
	if len(seeds) < targetSeeds {
		t.Fatalf("expected %d Level 2 PG seeds, got %d", targetSeeds, len(seeds))
	}

	// 1. Dynamic pgxpool adapter (UseSearchPath + VerifyTables).
	pgxWorker, err := NewWorkerWithOptions(ctx, WorkerOptions{DSN: dsn, Adapter: AdapterPGX})
	if err != nil {
		t.Fatalf("NewWorkerWithOptions(pgx) failed: %v", err)
	}
	defer func() {
		if closeErr := pgxWorker.Close(ctx); closeErr != nil {
			t.Errorf("pgxWorker.Close failed: %v", closeErr)
		}
	}()

	// 2. Dynamic database/sql (stdsql) adapter (UseSearchPath + VerifyTables).
	stdWorker, err := NewWorkerWithOptions(ctx, WorkerOptions{DSN: dsn, Adapter: AdapterStdSQL})
	if err != nil {
		t.Fatalf("NewWorkerWithOptions(stdsql) failed: %v", err)
	}
	stdSchema := stdWorker.Schema()

	// 3. Dynamic pgxpool + --sqlgen-inline host query expansion.
	inlineWorker, err := NewWorkerWithOptions(ctx, WorkerOptions{DSN: dsn, Adapter: AdapterPGX, SQLGenInline: true})
	if err != nil {
		t.Fatalf("NewWorkerWithOptions(sqlgen-inline) failed: %v", err)
	}
	defer func() {
		if closeErr := inlineWorker.Close(ctx); closeErr != nil {
			t.Errorf("inlineWorker.Close failed: %v", closeErr)
		}
	}()

	unsupported, inline := 0, 0
	batchRequests := make([]WorkerRequest, 0, len(seeds)+2)
	for i, s := range seeds {
		pgxGot, wErr := pgxWorker.EvaluateBundle(ctx, s.Bundle)
		if wErr != nil {
			t.Fatalf("Level 2 pgx failed on seed %s: [%s] %s", s.Bundle.Seed, wErr.Code, wErr.Message)
		}
		if diff := diffRequestResults("l2-pgx", pgxGot, "oracle", s.Expected); diff != "" {
			t.Fatalf("Level 2 pgx vs oracle mismatch on seed %s:\n%s", s.Bundle.Seed, diff)
		}

		stdGot, wErr := stdWorker.EvaluateBundle(ctx, s.Bundle)
		if wErr != nil {
			t.Fatalf("Level 2 stdsql failed on seed %s: [%s] %s", s.Bundle.Seed, wErr.Code, wErr.Message)
		}
		if diff := diffRequestResults("l2-stdsql", stdGot, "oracle", s.Expected); diff != "" {
			t.Fatalf("Level 2 stdsql vs oracle mismatch on seed %s:\n%s", s.Bundle.Seed, diff)
		}

		inlineGot, wErr := inlineWorker.EvaluateBundle(ctx, s.Bundle)
		if wErr != nil {
			t.Fatalf("Level 2 sqlgen-inline failed on seed %s: [%s] %s", s.Bundle.Seed, wErr.Code, wErr.Message)
		}
		if diff := diffRequestResults("l2-inline", inlineGot, "oracle", s.Expected, true); diff != "" {
			t.Fatalf("Level 2 sqlgen-inline vs oracle mismatch on seed %s:\n%s", s.Bundle.Seed, diff)
		}

		for r, request := range inlineGot {
			for o, output := range request.Operations {
				if output.Result.Kind == "unsupported" {
					if !strings.HasPrefix(s.Bundle.Requests[r].Operations[o].Kind, "sql.") {
						t.Fatalf("non-SQL operation reported unsupported: %s", output.ID)
					}
					if output.Result.Reason != "context-relation" && output.Result.Reason != "mixed-storage-authorized-ids" {
						t.Fatalf("unexpected unsupported reason: %s", output.Result.Reason)
					}
					unsupported++
				} else if strings.HasPrefix(s.Bundle.Requests[r].Operations[o].Kind, "sql.") {
					inline++
				}
			}
		}

		batchRequests = append(batchRequests, WorkerRequest{ID: fmt.Sprintf("l2-%d", i), Bundle: s.Bundle})
	}

	if unsupported == 0 || inline == 0 {
		t.Fatalf("expected both unsupported and supported inline operations, got %d unsupported and %d supported", unsupported, inline)
	}

	// Verify stdsql Close drops its isolated scratch schema.
	if err := stdWorker.Close(ctx); err != nil {
		t.Fatalf("stdWorker.Close failed: %v", err)
	}
	verifySchemaDropped(t, ctx, dsn, stdSchema)

	// Verify capability gating on SQLite and logical-timestamptz Level 2 bundles.
	if _, wErr := pgxWorker.EvaluateBundle(ctx, sqliteSeed.Bundle); wErr == nil || wErr.Code != "UNSUPPORTED_CAPABILITY" {
		t.Fatalf("expected UNSUPPORTED_CAPABILITY for sqlite Level 2 bundle, got %#v", wErr)
	}
	if _, wErr := pgxWorker.EvaluateBundle(ctx, tsSeed.Bundle); wErr == nil || wErr.Code != "UNSUPPORTED_CAPABILITY" {
		t.Fatalf("expected UNSUPPORTED_CAPABILITY for logical-timestamptz Level 2 bundle, got %#v", wErr)
	}

	// 4. Batched AOT Level 2 parity on driver: pgx/v5 (specialized & shared), including gated bundles.
	batchRequests = append(batchRequests,
		WorkerRequest{ID: "l2-sqlite", Bundle: sqliteSeed.Bundle},
		WorkerRequest{ID: "l2-logical-ts", Bundle: tsSeed.Bundle},
	)
	aotPGXRuns, err := EvaluateAOTBatchWithDriver(ctx, dsn, batchRequests, []string{"specialized", "shared"}, AdapterPGX)
	if err != nil {
		t.Fatalf("Level 2 EvaluateAOTBatch(pgx) failed: %v", err)
	}
	for _, run := range aotPGXRuns {
		for i := range seeds {
			resp := run.Responses[i]
			if !resp.OK {
				t.Fatalf("Level 2 AOT pgx/%s failed on seed %s: %#v", run.Mode, seeds[i].Bundle.Seed, resp.Error)
			}
			if diff := diffRequestResults("l2-aot-pgx-"+run.Mode, resp.Requests, "oracle", seeds[i].Expected); diff != "" {
				t.Fatalf("Level 2 AOT pgx/%s mismatch on seed %s:\n%s", run.Mode, seeds[i].Bundle.Seed, diff)
			}
		}
		for _, gatedIdx := range []int{len(seeds), len(seeds) + 1} {
			resp := run.Responses[gatedIdx]
			if resp.OK || resp.Error == nil || resp.Error.Code != "UNSUPPORTED_CAPABILITY" {
				t.Fatalf("Level 2 AOT pgx/%s expected UNSUPPORTED_CAPABILITY at idx %d, got %#v", run.Mode, gatedIdx, resp)
			}
		}
	}

	// 5. Batched AOT Level 2 parity on driver: stdsql (specialized & shared) + underscore entity name.
	underscoreFixture := buildUnderscoreEntityLevel2Fixture(t)
	stdAOTReqs := make([]WorkerRequest, 0, 11)
	for i := range min(10, len(seeds)) {
		stdAOTReqs = append(stdAOTReqs, WorkerRequest{ID: fmt.Sprintf("std-l2-%d", i), Bundle: seeds[i].Bundle})
	}
	stdAOTReqs = append(stdAOTReqs, WorkerRequest{ID: "std-l2-underscore", Bundle: underscoreFixture.Bundle})

	aotStdRuns, err := EvaluateAOTBatchWithDriver(ctx, dsn, stdAOTReqs, []string{"specialized", "shared"}, AdapterStdSQL)
	if err != nil {
		t.Fatalf("Level 2 EvaluateAOTBatch(stdsql) failed: %v", err)
	}
	for _, run := range aotStdRuns {
		for i := range min(10, len(seeds)) {
			resp := run.Responses[i]
			if !resp.OK {
				t.Fatalf("Level 2 AOT stdsql/%s failed on seed %s: %#v", run.Mode, seeds[i].Bundle.Seed, resp.Error)
			}
			if diff := diffRequestResults("l2-aot-stdsql-"+run.Mode, resp.Requests, "oracle", seeds[i].Expected); diff != "" {
				t.Fatalf("Level 2 AOT stdsql/%s mismatch on seed %s:\n%s", run.Mode, seeds[i].Bundle.Seed, diff)
			}
		}
		uResp := run.Responses[len(stdAOTReqs)-1]
		if !uResp.OK {
			t.Fatalf("Level 2 AOT stdsql/%s underscore entity failed: %#v", run.Mode, uResp.Error)
		}
		if diff := diffRequestResults("l2-aot-stdsql-underscore-"+run.Mode, uResp.Requests, "oracle", underscoreFixture.Expected); diff != "" {
			t.Fatalf("Level 2 AOT stdsql/%s underscore entity mismatch:\n%s", run.Mode, diff)
		}
	}
}

func TestLevel2TimestamptzMappedEpochsAndInt64Extremes(t *testing.T) {
	ctx := context.Background()
	dsn := testPostgresURL()

	actor := GroundValue{Kind: "identity", EntityType: "User", ID: "alice"}
	docPre1970Neg1 := GroundValue{Kind: "identity", EntityType: "Document", ID: "pre1970_neg1"}
	docPre1970Neg1000 := GroundValue{Kind: "identity", EntityType: "Document", ID: "pre1970_neg1000"}
	docEpochZero := GroundValue{Kind: "identity", EntityType: "Document", ID: "epoch_zero"}
	docContemp := GroundValue{Kind: "identity", EntityType: "Document", ID: "contemp"}
	docYear0001 := GroundValue{Kind: "identity", EntityType: "Document", ID: "year_0001"}
	docYear9999 := GroundValue{Kind: "identity", EntityType: "Document", ID: "year_9999"}
	docNullTs := GroundValue{Kind: "identity", EntityType: "Document", ID: "null_ts"}
	allDocs := []GroundValue{docPre1970Neg1, docPre1970Neg1000, docEpochZero, docContemp, docYear0001, docYear9999, docNullTs}

	strVal := func(s string) *GroundValue { return &GroundValue{Kind: "string", Value: s} }
	intVal := func(s string) *GroundValue { return &GroundValue{Kind: "int", Value: s} }

	policyVd := strings.Join([]string{
		`@database("postgres")`,
		`declare $now_s: int;`,
		`declare $now_ms: int;`,
		`@table("grants", u: "text", d: "text") declare direct(User, Document);`,
		`@table("events_s", d: "text", ts: "timestamptz:s") declare event_s(Document, int);`,
		`@table("events_ms", d: "text", ts: "timestamptz:ms") declare event_ms(Document, int);`,
		`allow(u: User, "gt_s", d: Document) if direct(u, d) and event_s(d, t) and t > $now_s;`,
		`allow(u: User, "ge_s", d: Document) if direct(u, d) and event_s(d, t) and t >= $now_s;`,
		`allow(u: User, "lt_s", d: Document) if direct(u, d) and event_s(d, t) and t < $now_s;`,
		`allow(u: User, "le_s", d: Document) if direct(u, d) and event_s(d, t) and t <= $now_s;`,
		`allow(u: User, "eq_s", d: Document) if direct(u, d) and event_s(d, t) and t = $now_s;`,
		`allow(u: User, "ne_s", d: Document) if direct(u, d) and event_s(d, t) and t != $now_s;`,
		`allow(u: User, "gt_ms", d: Document) if direct(u, d) and event_ms(d, t) and t > $now_ms;`,
		`allow(u: User, "ge_ms", d: Document) if direct(u, d) and event_ms(d, t) and t >= $now_ms;`,
		`allow(u: User, "lt_ms", d: Document) if direct(u, d) and event_ms(d, t) and t < $now_ms;`,
		`allow(u: User, "le_ms", d: Document) if direct(u, d) and event_ms(d, t) and t <= $now_ms;`,
		`allow(u: User, "eq_ms", d: Document) if direct(u, d) and event_ms(d, t) and t = $now_ms;`,
		`allow(u: User, "ne_ms", d: Document) if direct(u, d) and event_ms(d, t) and t != $now_ms;`,
		`allow(u: User, "lit_min_lt", d: Document) if direct(u, d) and event_ms(d, t) and t > -9223372036854775808;`,
		`allow(u: User, "lit_min_eq", d: Document) if direct(u, d) and event_ms(d, t) and t = -9223372036854775808;`,
		`allow(u: User, "lit_max_lt", d: Document) if direct(u, d) and event_ms(d, t) and t < 9223372036854775807;`,
		`allow(u: User, "lit_max_eq", d: Document) if direct(u, d) and event_ms(d, t) and t = 9223372036854775807;`,
		`allow(u: User, "lit_neg1_ms", d: Document) if direct(u, d) and event_ms(d, t) and t = -1;`,
		`allow(u: User, "cross_res", d: Document) if direct(u, d) and event_s(d, ts) and event_ms(d, tms) and ts = tms;`,
	}, "\n") + "\n"

	mkRule := func(id, action, pred, op string, rhs RuleTerm) RuleAst {
		return RuleAst{
			ID: id,
			Head: RuleHead{
				Predicate: "allow",
				Terms: []RuleTerm{
					{Kind: "var", Name: "u", TypeName: "User"},
					{Kind: "const", Value: &GroundValue{Kind: "string", Value: action}},
					{Kind: "var", Name: "d", TypeName: "Document"},
				},
			},
			Body: &ConditionAst{
				Kind: "and",
				Items: []ConditionAst{
					{Kind: "atom", Predicate: "direct", Terms: []RuleTerm{
						{Kind: "var", Name: "u", TypeName: "User"},
						{Kind: "var", Name: "d", TypeName: "Document"},
					}},
					{Kind: "atom", Predicate: pred, Terms: []RuleTerm{
						{Kind: "var", Name: "d", TypeName: "Document"},
						{Kind: "var", Name: "t", TypeName: "int"},
					}},
					{Kind: "cmp", Op: op, Left: &RuleTerm{Kind: "var", Name: "t", TypeName: "int"}, Right: &rhs},
				},
			},
		}
	}

	nowS := RuleTerm{Kind: "global", Name: "now_s", TypeName: "int"}
	nowMS := RuleTerm{Kind: "global", Name: "now_ms", TypeName: "int"}
	allows := []RuleAst{
		mkRule("r_gt_s", "gt_s", "event_s", "gt", nowS),
		mkRule("r_ge_s", "ge_s", "event_s", "gte", nowS),
		mkRule("r_lt_s", "lt_s", "event_s", "lt", nowS),
		mkRule("r_le_s", "le_s", "event_s", "lte", nowS),
		mkRule("r_eq_s", "eq_s", "event_s", "eq", nowS),
		mkRule("r_ne_s", "ne_s", "event_s", "neq", nowS),
		mkRule("r_gt_ms", "gt_ms", "event_ms", "gt", nowMS),
		mkRule("r_ge_ms", "ge_ms", "event_ms", "gte", nowMS),
		mkRule("r_lt_ms", "lt_ms", "event_ms", "lt", nowMS),
		mkRule("r_le_ms", "le_ms", "event_ms", "lte", nowMS),
		mkRule("r_eq_ms", "eq_ms", "event_ms", "eq", nowMS),
		mkRule("r_ne_ms", "ne_ms", "event_ms", "neq", nowMS),
		mkRule("r_lit_min_lt", "lit_min_lt", "event_ms", "gt", RuleTerm{Kind: "const", Value: intVal("-9223372036854775808")}),
		mkRule("r_lit_min_eq", "lit_min_eq", "event_ms", "eq", RuleTerm{Kind: "const", Value: intVal("-9223372036854775808")}),
		mkRule("r_lit_max_lt", "lit_max_lt", "event_ms", "lt", RuleTerm{Kind: "const", Value: intVal("9223372036854775807")}),
		mkRule("r_lit_max_eq", "lit_max_eq", "event_ms", "eq", RuleTerm{Kind: "const", Value: intVal("9223372036854775807")}),
		mkRule("r_lit_neg1_ms", "lit_neg1_ms", "event_ms", "eq", RuleTerm{Kind: "const", Value: intVal("-1")}),
		{
			ID: "r_cross_res",
			Head: RuleHead{
				Predicate: "allow",
				Terms: []RuleTerm{
					{Kind: "var", Name: "u", TypeName: "User"},
					{Kind: "const", Value: &GroundValue{Kind: "string", Value: "cross_res"}},
					{Kind: "var", Name: "d", TypeName: "Document"},
				},
			},
			Body: &ConditionAst{
				Kind: "and",
				Items: []ConditionAst{
					{Kind: "atom", Predicate: "direct", Terms: []RuleTerm{
						{Kind: "var", Name: "u", TypeName: "User"},
						{Kind: "var", Name: "d", TypeName: "Document"},
					}},
					{Kind: "atom", Predicate: "event_s", Terms: []RuleTerm{
						{Kind: "var", Name: "d", TypeName: "Document"},
						{Kind: "var", Name: "ts", TypeName: "int"},
					}},
					{Kind: "atom", Predicate: "event_ms", Terms: []RuleTerm{
						{Kind: "var", Name: "d", TypeName: "Document"},
						{Kind: "var", Name: "tms", TypeName: "int"},
					}},
					{Kind: "cmp", Op: "eq", Left: &RuleTerm{Kind: "var", Name: "ts", TypeName: "int"}, Right: &RuleTerm{Kind: "var", Name: "tms", TypeName: "int"}},
				},
			},
		},
	}

	grantRows := make([]map[string]*GroundValue, 0, len(allDocs))
	for _, doc := range allDocs {
		grantRows = append(grantRows, map[string]*GroundValue{"u": strVal("alice"), "d": strVal(doc.ID)})
	}

	mkOpsForReq := func(actions []string) []BundleOperation {
		ops := make([]BundleOperation, 0)
		idx := 0
		for _, act := range actions {
			ops = append(ops,
				BundleOperation{ID: fmt.Sprintf("enum_%d_%s", idx, act), Kind: "enumerate", Actor: &actor, Action: act, ResourceType: "Document"},
				BundleOperation{ID: fmt.Sprintf("sqle_%d_%s", idx, act), Kind: "sql.exists", Correlated: idx%2 == 1, Actor: &actor, Action: act, CandidateDomain: allDocs},
				BundleOperation{ID: fmt.Sprintf("sqlen_%d_%s", idx, act), Kind: "sql.enumerate", Actor: &actor, Action: act, ResourceType: "Document", CandidateDomain: allDocs},
			)
			idx++
		}
		ops = append(ops,
			BundleOperation{ID: "qry_s", Kind: "query", Predicate: "event_s", Args: []QueryArg{{Free: "d", TypeName: "Document"}, {Free: "t", TypeName: "int"}}},
			BundleOperation{ID: "qry_ms", Kind: "query", Predicate: "event_ms", Args: []QueryArg{{Free: "d", TypeName: "Document"}, {Free: "t", TypeName: "int"}}},
		)
		return ops
	}

	coreActions := []string{"gt_s", "ge_s", "lt_s", "le_s", "eq_s", "ne_s", "gt_ms", "ge_ms", "lt_ms", "le_ms", "eq_ms", "ne_ms"}
	litActions := []string{"lit_min_lt", "lit_min_eq", "lit_max_lt", "lit_max_eq", "lit_neg1_ms", "cross_res"}

	bundle := SemanticBundle{
		Version:      1,
		Seed:         "ts-mapped-epochs-int64-extremes",
		Level:        "physical-sql",
		Capabilities: []string{"core-deductive", "core-mapped-pg", "int64-full"},
		Declarations: Declarations{
			Entities: []string{"User", "Document"},
			Globals: []GlobalDecl{
				{Name: "now_s", TypeName: "int"},
				{Name: "now_ms", TypeName: "int"},
			},
			Predicates: []PredicateDecl{
				{Name: "direct", ArgTypes: []string{"User", "Document"}, Kind: "fact"},
				{Name: "event_s", ArgTypes: []string{"Document", "int"}, Kind: "fact"},
				{Name: "event_ms", ArgTypes: []string{"Document", "int"}, Kind: "fact"},
			},
			Tables: []TableMappingDecl{
				{Predicate: "direct", TableName: "grants", Columns: []TableMappingColumn{{Column: "u", TermType: "User"}, {Column: "d", TermType: "Document"}}},
				{Predicate: "event_s", TableName: "events_s", Columns: []TableMappingColumn{{Column: "d", TermType: "Document"}, {Column: "ts", TermType: "int"}}},
				{Predicate: "event_ms", TableName: "events_ms", Columns: []TableMappingColumn{{Column: "d", TermType: "Document"}, {Column: "ts", TermType: "int"}}},
			},
		},
		Rules:            Rules{Helpers: []RuleAst{}, Allows: allows, Denies: []RuleAst{}},
		RenderedPolicyVd: policyVd,
		GroundFacts:      []GroundFact{},
		PhysicalTables: []PhysicalTable{
			{
				TableName: "grants",
				Columns: []PhysicalColumn{
					{Name: "u", SQLType: "text", Nullable: false},
					{Name: "d", SQLType: "text", Nullable: false},
				},
				Rows: grantRows,
			},
			{
				TableName: "events_s",
				Columns: []PhysicalColumn{
					{Name: "d", SQLType: "text", Nullable: false},
					{Name: "ts", SQLType: "timestamptz:s", Nullable: true},
				},
				Rows: []map[string]*GroundValue{
					{"d": strVal(docPre1970Neg1.ID), "ts": intVal("-1")},
					{"d": strVal(docPre1970Neg1000.ID), "ts": intVal("-86400")},
					{"d": strVal(docEpochZero.ID), "ts": intVal("0")},
					{"d": strVal(docContemp.ID), "ts": intVal("1700000000")},
					{"d": strVal(docYear0001.ID), "ts": intVal("-62135596800")},
					{"d": strVal(docYear9999.ID), "ts": intVal("253402300799")},
					{"d": strVal(docNullTs.ID), "ts": nil},
					// Duplicate row
					{"d": strVal(docPre1970Neg1.ID), "ts": intVal("-1")},
				},
			},
			{
				TableName: "events_ms",
				Columns: []PhysicalColumn{
					{Name: "d", SQLType: "text", Nullable: false},
					{Name: "ts", SQLType: "timestamptz:ms", Nullable: true},
				},
				Rows: []map[string]*GroundValue{
					{"d": strVal(docPre1970Neg1.ID), "ts": intVal("-1")},
					{"d": strVal(docPre1970Neg1000.ID), "ts": intVal("-1000")},
					{"d": strVal(docEpochZero.ID), "ts": intVal("0")},
					{"d": strVal(docContemp.ID), "ts": intVal("1700000000123")},
					{"d": strVal(docYear0001.ID), "ts": intVal("-62135596800000")},
					{"d": strVal(docYear9999.ID), "ts": intVal("253402300799999")},
					{"d": strVal(docNullTs.ID), "ts": nil},
				},
			},
		},
		Requests: []BundleRequest{
			{
				ID: "req_neg_epoch",
				RuntimeBindings: map[string]GroundValue{
					"now_s":  *intVal("-1"),
					"now_ms": *intVal("-1"),
				},
				ContextFacts: []GroundFact{},
				Operations:   append(mkOpsForReq(coreActions), mkOpsForReq(litActions)...),
			},
			{
				ID: "req_zero_and_neg1000",
				RuntimeBindings: map[string]GroundValue{
					"now_s":  *intVal("0"),
					"now_ms": *intVal("-1000"),
				},
				ContextFacts: []GroundFact{},
				Operations:   mkOpsForReq(coreActions),
			},
			{
				ID: "req_int64_min",
				RuntimeBindings: map[string]GroundValue{
					"now_s":  *intVal("-9223372036854775808"),
					"now_ms": *intVal("-9223372036854775808"),
				},
				ContextFacts: []GroundFact{},
				Operations:   mkOpsForReq(coreActions),
			},
			{
				ID: "req_int64_max",
				RuntimeBindings: map[string]GroundValue{
					"now_s":  *intVal("9223372036854775807"),
					"now_ms": *intVal("9223372036854775807"),
				},
				ContextFacts: []GroundFact{},
				Operations:   mkOpsForReq(coreActions),
			},
		},
	}

	expected := evaluateBundleWithOracle(t, bundle)

	for _, tc := range []struct {
		name string
		opts WorkerOptions
	}{
		{"pgx", WorkerOptions{DSN: dsn, Adapter: AdapterPGX}},
		{"stdsql", WorkerOptions{DSN: dsn, Adapter: AdapterStdSQL}},
		{"pgx-sqlgen-inline", WorkerOptions{DSN: dsn, Adapter: AdapterPGX, SQLGenInline: true}},
		{"stdsql-sqlgen-inline", WorkerOptions{DSN: dsn, Adapter: AdapterStdSQL, SQLGenInline: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w, err := NewWorkerWithOptions(ctx, tc.opts)
			if err != nil {
				t.Fatalf("NewWorkerWithOptions(%s) failed: %v", tc.name, err)
			}
			defer w.Close(ctx)
			got, wErr := w.EvaluateBundle(ctx, bundle)
			if wErr != nil {
				t.Fatalf("%s EvaluateBundle failed: [%s] %s", tc.name, wErr.Code, wErr.Message)
			}
			if diff := diffRequestResults(tc.name, got, "oracle", expected, tc.opts.SQLGenInline); diff != "" {
				t.Fatalf("%s vs oracle mismatch:\n%s", tc.name, diff)
			}
		})
	}

	// Verify AOT specialized & shared on both pgx and stdsql for timestamptz:s/timestamptz:ms + int64 extremes.
	for _, driver := range []string{AdapterPGX, AdapterStdSQL} {
		t.Run("aot-"+driver, func(t *testing.T) {
			runs, err := EvaluateAOTBatchWithDriver(ctx, dsn, []WorkerRequest{{ID: "ts-aot", Bundle: bundle}}, []string{"specialized", "shared"}, driver)
			if err != nil {
				t.Fatalf("AOT %s failed: %v", driver, err)
			}
			for _, run := range runs {
				if len(run.Responses) != 1 || !run.Responses[0].OK {
					t.Fatalf("AOT %s/%s failed: %#v", driver, run.Mode, run.Responses)
				}
				if diff := diffRequestResults("aot-"+driver+"-"+run.Mode, run.Responses[0].Requests, "oracle", expected); diff != "" {
					t.Fatalf("AOT %s/%s mismatch:\n%s", driver, run.Mode, diff)
				}
			}
		})
	}
}

func TestSQLGenInlineHostQueriesAndContextRejection(t *testing.T) {
	ctx := context.Background()
	dsn := testPostgresURL()

	const (
		uAlice = "11111111-1111-4111-8111-111111111111"
		d1     = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"
		d2     = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2"
		d3     = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3"
	)

	actor := GroundValue{Kind: "identity", EntityType: "User", ID: uAlice}
	doc1 := GroundValue{Kind: "identity", EntityType: "Document", ID: d1}
	doc2 := GroundValue{Kind: "identity", EntityType: "Document", ID: d2}
	doc3 := GroundValue{Kind: "identity", EntityType: "Document", ID: d3}
	strVal := func(s string) *GroundValue { return &GroundValue{Kind: "string", Value: s} }
	intVal := func(s string) *GroundValue { return &GroundValue{Kind: "int", Value: s} }

	// Mixed uuid + varchar storage on Document, plus one used and one unused global to test parameter compaction.
	policyVd := strings.Join([]string{
		`@database("postgres")`,
		`declare $min_level: int;`,
		`declare $unused_global: string;`,
		`@table("uuid_grants", actor_id: "uuid", doc_id: "uuid", lvl: "integer") declare ugrant(User, Document, int);`,
		`@table("legacy_grants", actor_id: "text", doc_id: "varchar") declare lgrant(User, Document);`,
		`allow(u: User, "read", d: Document) if ugrant(u, d, lvl) and lvl >= $min_level;`,
		`allow(u: User, "read", d: Document) if lgrant(u, d);`,
		`allow(u: User, "uuid_only", d: Document) if ugrant(u, d, lvl) and lvl >= $min_level;`,
	}, "\n") + "\n"

	bundle := SemanticBundle{
		Version:      1,
		Seed:         "sqlgen-inline-mixed-uuid",
		Level:        "physical-sql",
		Capabilities: []string{"core-deductive", "core-mapped-pg", "sql-inline", "correlated"},
		Declarations: Declarations{
			Entities: []string{"User", "Document"},
			Globals: []GlobalDecl{
				{Name: "min_level", TypeName: "int"},
				{Name: "unused_global", TypeName: "string"},
			},
			Predicates: []PredicateDecl{
				{Name: "ugrant", ArgTypes: []string{"User", "Document", "int"}, Kind: "fact"},
				{Name: "lgrant", ArgTypes: []string{"User", "Document"}, Kind: "fact"},
			},
			Tables: []TableMappingDecl{
				{Predicate: "ugrant", TableName: "uuid_grants", Columns: []TableMappingColumn{
					{Column: "actor_id", TermType: "User"},
					{Column: "doc_id", TermType: "Document"},
					{Column: "lvl", TermType: "int"},
				}},
				{Predicate: "lgrant", TableName: "legacy_grants", Columns: []TableMappingColumn{
					{Column: "actor_id", TermType: "User"},
					{Column: "doc_id", TermType: "Document"},
				}},
			},
		},
		PhysicalTables: []PhysicalTable{
			{
				TableName: "uuid_grants",
				Columns: []PhysicalColumn{
					{Name: "actor_id", SQLType: "uuid", Nullable: false},
					{Name: "doc_id", SQLType: "uuid", Nullable: false},
					{Name: "lvl", SQLType: "integer", Nullable: false},
				},
				Rows: []map[string]*GroundValue{
					{"actor_id": strVal(uAlice), "doc_id": strVal(d1), "lvl": intVal("10")},
					{"actor_id": strVal(uAlice), "doc_id": strVal(d3), "lvl": intVal("2")},
				},
			},
			{
				TableName: "legacy_grants",
				Columns: []PhysicalColumn{
					{Name: "actor_id", SQLType: "text", Nullable: false},
					{Name: "doc_id", SQLType: "varchar", Nullable: false},
				},
				Rows: []map[string]*GroundValue{
					{"actor_id": strVal(uAlice), "doc_id": strVal(d2)},
				},
			},
		},
		RenderedPolicyVd: policyVd,
	}

	w, err := NewWorkerWithOptions(ctx, WorkerOptions{DSN: dsn, Adapter: AdapterPGX, SQLGenInline: true})
	if err != nil {
		t.Fatalf("NewWorkerWithOptions failed: %v", err)
	}
	defer w.Close(ctx)

	plan, wErr := PrepareLevel2(bundle)
	if wErr != nil {
		t.Fatalf("PrepareLevel2 failed: %#v", wErr)
	}
	if err := provisionLevel2Tables(ctx, w.exec, w.schema, plan.DDL, bundle.PhysicalTables); err != nil {
		t.Fatalf("provisionLevel2Tables failed: %v", err)
	}

	gen, err := sqlgen.New(sqlgen.Config{Policy: plan.PolicyVd, UseSearchPath: true})
	if err != nil {
		t.Fatalf("sqlgen.New failed: %v", err)
	}

	req := BundleRequest{
		ID: "r0",
		RuntimeBindings: map[string]GroundValue{
			"min_level":     *intVal("5"),
			"unused_global": *strVal("ignored"),
		},
	}
	orderedCandidates := []GroundValue{doc2, doc3, doc1, doc2, doc1}
	wantOrdered := []InlineSQLRow{
		{Seq: 0, Value: doc2},
		{Seq: 2, Value: doc1},
		{Seq: 3, Value: doc2},
		{Seq: 4, Value: doc1},
	}

	for _, correlated := range []bool{false, true} {
		t.Run(fmt.Sprintf("exists-correlated-%t", correlated), func(t *testing.T) {
			op := BundleOperation{
				ID:              "sqle",
				Kind:            "sql.exists",
				Correlated:      correlated,
				Actor:           &actor,
				Action:          "read",
				CandidateDomain: orderedCandidates,
			}
			outcome, reason, err := runInlineSQLExistsForType(ctx, w.exec, gen, bundle, req, op, "Document", orderedCandidates)
			if err != nil || reason != "" {
				t.Fatalf("runInlineSQLExistsForType(correlated=%t) failed: reason=%s err=%v", correlated, reason, err)
			}
			if !reflect.DeepEqual(outcome.Rows, wantOrdered) {
				t.Fatalf("ordered duplicate rows mismatch:\ngot:  %#v\nwant: %#v\nsql:\n%s", outcome.Rows, wantOrdered, outcome.ExpandedSQL)
			}
		})
	}

	t.Run("authorized_ids-join-on-single-storage-action", func(t *testing.T) {
		op := BundleOperation{
			ID:              "sqlen",
			Kind:            "sql.enumerate",
			Actor:           &actor,
			Action:          "uuid_only",
			ResourceType:    "Document",
			CandidateDomain: orderedCandidates,
		}
		res, err := executeInlineSQLEnumerate(ctx, w.exec, gen, bundle, req, op)
		if err != nil {
			t.Fatalf("executeInlineSQLEnumerate failed: %v", err)
		}
		want := valuesResult([]GroundValue{doc1})
		if !reflect.DeepEqual(res, want) {
			t.Fatalf("sql.enumerate mismatch: got %#v, want %#v", res, want)
		}
	})

	t.Run("mixed-storage enumeration is unsupported", func(t *testing.T) {
		op := BundleOperation{ID: "mixed", Kind: "sql.enumerate", Actor: &actor, Action: "read", ResourceType: "Document", CandidateDomain: orderedCandidates}
		res, err := executeInlineSQLEnumerate(ctx, w.exec, gen, bundle, req, op)
		if err != nil || res.Kind != "unsupported" || res.Reason != "mixed-storage-authorized-ids" {
			t.Fatalf("expected unsupported mixed-storage operation, got %#v err=%v", res, err)
		}
	})

	t.Run("rejects reachable @context predicate without panicking", func(t *testing.T) {
		ctxPolicy := `@database("postgres")
@table("grants", u: "text", d: "text") declare grant(User, Document);
@context declare ctx_grant(User, Document);
allow(u: User, "read", d: Document) if grant(u, d);
allow(u: User, "read", d: Document) if ctx_grant(u, d);
`
		ctxGen, err := sqlgen.New(sqlgen.Config{Policy: ctxPolicy, UseSearchPath: true})
		if err != nil {
			t.Fatalf("sqlgen.New(ctxPolicy) failed: %v", err)
		}
		_, err = ctxGen.InlineSQL("ctx.sql", `SELECT c.id FROM docs AS c WHERE verdict.is_authorized(User($1::text), 'read', Document(c.id::text))`)
		if err == nil || !strings.Contains(err.Error(), "@context") {
			t.Fatalf("expected @context rejection error, got %v", err)
		}
		ctxBundle := SemanticBundle{Declarations: Declarations{Entities: []string{"User", "Document"}}, RenderedPolicyVd: ctxPolicy}
		for _, kind := range []string{"sql.exists", "sql.enumerate"} {
			op := BundleOperation{ID: kind, Kind: kind, Actor: &actor, Action: "read", ResourceType: "Document", CandidateDomain: orderedCandidates}
			res, err := executeInlineSQLOperation(ctx, w.exec, ctxGen, ctxBundle, BundleRequest{}, op)
			if err != nil || res.Kind != "unsupported" || res.Reason != "context-relation" {
				t.Fatalf("expected unsupported context operation %s, got %#v err=%v", kind, res, err)
			}
		}

	})

	t.Run("rejects host SQL lint violation without panicking", func(t *testing.T) {
		_, err := gen.InlineSQL("bad_or.sql",
			`SELECT c.id FROM "vconf_cand_inline_exists" AS c WHERE c.seq = 0 OR verdict.is_authorized(User($1::uuid), 'uuid_only', Document(c.id::uuid), $min_level => $2::bigint)`)
		if err == nil || !strings.Contains(err.Error(), "unparenthesized-or-guard") {
			t.Fatalf("expected unparenthesized-or-guard lint error, got %v", err)
		}
	})
}

func TestNegativeStdioNoPanic(t *testing.T) {
	t.Parallel()

	validPolicy := `@database("postgres")
@table("grants", u: "text", d: "text") declare grant(User, Document);
allow(u: User, "read", d: Document) if grant(u, d);
`
	ctxPolicy := `@database("postgres")
@context declare ctx_grant(User, Document);
allow(u: User, "read", d: Document) if ctx_grant(u, d);
`

	cases := []struct {
		id           string
		policyVd     string
		inlineSQL    string
		wantRejected bool
	}{
		{id: "empty-policy", policyVd: "", wantRejected: true},
		{id: "unterminated-string", policyVd: `@database("postgres")` + "\nallow(u, \"unterminated", wantRejected: true},
		{id: "null-bytes", policyVd: "@database(\"postgres\")\x00declare bad(User);", wantRejected: true},
		{id: "broken-table-where", policyVd: `@database("postgres") @table("t", a: "text") @where(a == ) declare p(User);`, wantRejected: true},
		{id: "deep-parens", policyVd: `@database("postgres") allow(u, "r", d) if ` + strings.Repeat("(", 64) + "a = 1" + strings.Repeat(")", 64) + ";", wantRejected: true},
		{id: "unclosed-inline-call", policyVd: validPolicy, inlineSQL: `SELECT c.id FROM docs c WHERE verdict.is_authorized(User($1), 'read', Document(c.id)`, wantRejected: true},
		{id: "unknown-inline-fn", policyVd: validPolicy, inlineSQL: `SELECT c.id FROM docs c WHERE verdict.not_a_fn(User($1), 'read', Document(c.id))`, wantRejected: true},
		{id: "lint-or-bypass", policyVd: validPolicy, inlineSQL: `SELECT c.id FROM docs c WHERE c.public = true OR verdict.is_authorized(User($1), 'read', Document(c.id))`, wantRejected: true},
		{id: "context-inline-reject", policyVd: ctxPolicy, inlineSQL: `SELECT c.id FROM docs c WHERE verdict.is_authorized(User($1), 'read', Document(c.id))`, wantRejected: true},
		{id: "valid-policy-and-sql", policyVd: validPolicy, inlineSQL: `SELECT c.id FROM docs c WHERE verdict.is_authorized(User($1), 'read', Document(c.id))`, wantRejected: false},
	}

	var lines []string
	for _, tc := range cases {
		lines = append(lines, mustJSON(t, NegativeRequest{
			ID:        tc.id,
			PolicyVd:  tc.policyVd,
			InlineSQL: tc.inlineSQL,
		}))
	}
	lines = append(lines, "{malformed-json")

	var out bytes.Buffer
	if err := ServeNegativeStdio(strings.NewReader(strings.Join(lines, "\n")+"\n"), &out); err != nil {
		t.Fatalf("ServeNegativeStdio failed: %v", err)
	}

	outLines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(outLines) != len(cases)+1 {
		t.Fatalf("expected %d NDJSON responses, got %d:\n%s", len(cases)+1, len(outLines), out.String())
	}

	for i, tc := range cases {
		var resp NegativeResponse
		if err := json.Unmarshal([]byte(outLines[i]), &resp); err != nil {
			t.Fatalf("unmarshal negative response %s: %v", tc.id, err)
		}
		if !resp.OK || resp.ID != tc.id || resp.Rejected == nil || *resp.Rejected != tc.wantRejected {
			t.Fatalf("case %s: got %+v (raw=%s), want ok=true rejected=%t", tc.id, resp, outLines[i], tc.wantRejected)
		}
	}

	var badJSON NegativeResponse
	if err := json.Unmarshal([]byte(outLines[len(cases)]), &badJSON); err != nil {
		t.Fatalf("unmarshal invalid json response: %v", err)
	}
	if badJSON.OK || badJSON.Error == nil || badJSON.Error.Code != "INVALID_JSON" {
		t.Fatalf("expected INVALID_JSON, got %+v", badJSON)
	}

	// Verify recover() converts a panic into ok=false with code=PANIC.
	panicResp := evaluateNegativeWithHook(NegativeRequest{ID: "panic-check"}, func() {
		panic("simulated compiler panic")
	})
	if panicResp.OK || panicResp.ID != "panic-check" || panicResp.Error == nil || panicResp.Error.Code != "PANIC" || !strings.Contains(panicResp.Error.Message, "simulated compiler panic") {
		t.Fatalf("expected PANIC error from recover(), got %+v", panicResp)
	}
}

func buildUnderscoreEntityLevel2Fixture(t *testing.T) oracleSeedFixture {
	t.Helper()
	actor := GroundValue{Kind: "identity", EntityType: "Org_User", ID: "alice"}
	doc1 := GroundValue{Kind: "identity", EntityType: "Doc_Item", ID: "d1"}
	doc2 := GroundValue{Kind: "identity", EntityType: "Doc_Item", ID: "d2"}
	strVal := func(s string) *GroundValue { return &GroundValue{Kind: "string", Value: s} }

	bundle := SemanticBundle{
		Version:      1,
		Seed:         "l2-underscore-entity",
		Level:        "physical-sql",
		Capabilities: []string{"core-deductive", "core-mapped-pg"},
		Declarations: Declarations{
			Entities: []string{"Org_User", "Doc_Item"},
			Globals:  []GlobalDecl{},
			Predicates: []PredicateDecl{
				{Name: "item_grant", ArgTypes: []string{"Org_User", "Doc_Item"}, Kind: "fact"},
			},
			Tables: []TableMappingDecl{
				{Predicate: "item_grant", TableName: "item_grants", Columns: []TableMappingColumn{
					{Column: "user_id", TermType: "Org_User"},
					{Column: "item_id", TermType: "Doc_Item"},
				}},
			},
		},
		Rules: Rules{
			Helpers: []RuleAst{},
			Allows: []RuleAst{
				{
					ID: "ra_0",
					Head: RuleHead{
						Predicate: "allow",
						Terms: []RuleTerm{
							{Kind: "var", Name: "u", TypeName: "Org_User"},
							{Kind: "const", Value: &GroundValue{Kind: "string", Value: "read"}},
							{Kind: "var", Name: "d", TypeName: "Doc_Item"},
						},
					},
					Body: &ConditionAst{
						Kind:      "atom",
						Predicate: "item_grant",
						Terms: []RuleTerm{
							{Kind: "var", Name: "u", TypeName: "Org_User"},
							{Kind: "var", Name: "d", TypeName: "Doc_Item"},
						},
					},
				},
			},
			Denies: []RuleAst{},
		},
		RenderedPolicyVd: "@database(\"postgres\")\n@table(\"item_grants\", user_id: \"text\", item_id: \"text\") declare item_grant(Org_User, Doc_Item);\nallow(u: Org_User, \"read\", d: Doc_Item) if item_grant(u, d);\n",
		GroundFacts:      []GroundFact{},
		PhysicalTables: []PhysicalTable{
			{
				TableName: "item_grants",
				Columns: []PhysicalColumn{
					{Name: "user_id", SQLType: "text", Nullable: false},
					{Name: "item_id", SQLType: "text", Nullable: false},
				},
				Rows: []map[string]*GroundValue{
					{"user_id": strVal("alice"), "item_id": strVal("d1")},
				},
			},
		},
		Requests: []BundleRequest{
			{
				ID:              "req_0",
				RuntimeBindings: map[string]GroundValue{},
				ContextFacts:    []GroundFact{},
				Operations: []BundleOperation{
					{ID: "auth_yes", Kind: "authorize", Actor: &actor, Action: "read", Resource: &doc1},
					{ID: "auth_no", Kind: "authorize", Actor: &actor, Action: "read", Resource: &doc2},
					{ID: "enum", Kind: "enumerate", Actor: &actor, Action: "read", ResourceType: "Doc_Item"},
					{ID: "filt", Kind: "filter", Actor: &actor, Action: "read", Candidates: []GroundValue{doc2, doc1, doc1}},
					{ID: "sqle", Kind: "sql.exists", Correlated: true, Actor: &actor, Action: "read", CandidateDomain: []GroundValue{doc2, doc1}},
					{ID: "sqlen", Kind: "sql.enumerate", Actor: &actor, Action: "read", ResourceType: "Doc_Item", CandidateDomain: []GroundValue{doc2, doc1}},
				},
			},
		},
	}
	return oracleSeedFixture{
		Bundle:   bundle,
		Expected: evaluateBundleWithOracle(t, bundle),
	}
}

func evaluateBundleWithOracle(t *testing.T, bundle SemanticBundle) []RequestResult {
	t.Helper()
	repoRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	bundleJSON, err := json.Marshal(bundle)
	if err != nil {
		t.Fatalf("marshal bundle for oracle: %v", err)
	}
	cmd := exec.Command("node", "--input-type=module", "-e", `
import { evaluateBundle } from "./packages/oracle/dist/index.js";
let data = "";
for await (const chunk of process.stdin) data += chunk;
const bundle = JSON.parse(data);
process.stdout.write(JSON.stringify(evaluateBundle(bundle)));
`)
	cmd.Dir = repoRoot
	cmd.Stdin = bytes.NewReader(bundleJSON)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("oracle evaluateBundle failed: %v\nstderr:\n%s", err, stderr.String())
	}
	var expected []RequestResult
	if err := json.Unmarshal(stdout.Bytes(), &expected); err != nil {
		t.Fatalf("decode oracle result: %v\nstdout:\n%s", err, stdout.String())
	}
	return expected
}

func generateOracleLevel2Seeds(t *testing.T, prefix string, count int) (supported []oracleSeedFixture, sqliteSeed oracleSeedFixture, tsSeed oracleSeedFixture) {
	t.Helper()
	repoRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	script := fmt.Sprintf(`
import { generateBundle } from "./harness/fuzzer/dist/index.js";
import { evaluateBundle } from "./packages/oracle/dist/index.js";

function hasMutualRecursion(bundle) {
  const referencesMutA = (condition) => {
    if (!condition) return false;
    if (condition.kind === "atom") return condition.predicate === "mut_a";
    if (condition.kind === "and" || condition.kind === "or") return condition.items.some(referencesMutA);
    return false;
  };
  return bundle.rules.helpers.some((r) => r.head.predicate === "mut_b" && referencesMutA(r.body));
}

const target = %d;
const prefix = %q;
const supported = [];
let sqliteSeed = null;
let tsSeed = null;

for (let i = 0; supported.length < target || sqliteSeed === null || tsSeed === null; i++) {
  const bundle = generateBundle({ seed: prefix + "-" + i, level: "physical-sql" });
  if (bundle.capabilities.includes("core-mapped-sqlite") && !bundle.capabilities.includes("core-mapped-pg")) {
    if (sqliteSeed === null) {
      sqliteSeed = { bundle, expected: evaluateBundle(bundle) };
    }
    continue;
  }
  if (bundle.capabilities.includes("timestamptz")) {
    if (tsSeed === null) {
      tsSeed = { bundle, expected: evaluateBundle(bundle) };
    }
    continue;
  }
  if (hasMutualRecursion(bundle)) {
    continue;
  }
  if (supported.length < target) {
    supported.push({ bundle, expected: evaluateBundle(bundle) });
  }
}
process.stdout.write(JSON.stringify({ supported, sqliteSeed, tsSeed }));
`, count, prefix)

	cmd := exec.Command("node", "--input-type=module", "-e", script)
	cmd.Dir = repoRoot
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("generate oracle Level 2 seeds failed: %v\nstderr:\n%s", err, stderr.String())
	}
	var payload struct {
		Supported  []oracleSeedFixture `json:"supported"`
		SqliteSeed oracleSeedFixture   `json:"sqliteSeed"`
		TsSeed     oracleSeedFixture   `json:"tsSeed"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &payload); err != nil {
		t.Fatalf("decode Level 2 oracle fixtures: %v", err)
	}
	return payload.Supported, payload.SqliteSeed, payload.TsSeed
}

func verifySchemaDropped(t *testing.T, ctx context.Context, dsn, schema string) {
	t.Helper()
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("verify cleanup connect: %v", err)
	}
	defer conn.Close(ctx)
	var exists bool
	if err := conn.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = $1)", schema).Scan(&exists); err != nil {
		t.Fatalf("verify cleanup query: %v", err)
	}
	if exists {
		t.Fatalf("scratch schema %q was not dropped on Close", schema)
	}
}

func TestHistoricalSQLGenEmptyAllowUUID(t *testing.T) {
	data, err := os.ReadFile("../../reproducers/go-0.3.0-alpha.10/sqlgen-empty-allow-uuid.json")
	if err != nil {
		t.Fatal(err)
	}
	var bundle SemanticBundle
	if err := json.Unmarshal(data, &bundle); err != nil {
		t.Fatal(err)
	}
	expected := evaluateBundleWithOracle(t, bundle)
	cmd := exec.Command("go", "run", ".", "--stdio", "--sqlgen-inline", "--dsn", testPostgresURL())
	cmd.Stdin = strings.NewReader(mustJSON(t, WorkerRequest{ID: "repro", Bundle: bundle}) + "\n")
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("runner: %v\n%s", err, output)
	}
	var response WorkerResponse
	if err := json.Unmarshal(output, &response); err != nil {
		t.Fatalf("response: %v\n%s", err, output)
	}
	if !response.OK {
		t.Fatalf("runner rejected bundle: %+v", response)
	}
	if diff := diffRequestResults("sqlgen-inline", response.Requests, "oracle", expected); diff != "" {
		t.Fatal(diff)
	}
}

func TestHistoricalUntypedTableArgumentNoPanic(t *testing.T) {
	data, err := os.ReadFile("../../reproducers/go-0.3.0-alpha.10/untyped-table-arg-panic.json")
	if err != nil {
		t.Fatal(err)
	}
	var request NegativeRequest
	if err := json.Unmarshal(data, &request); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("go", "run", ".", "--negative-stdio")
	cmd.Stdin = strings.NewReader(mustJSON(t, request) + "\n")
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("runner: %v\n%s", err, output)
	}
	var response NegativeResponse
	if err := json.Unmarshal(output, &response); err != nil {
		t.Fatalf("response: %v\n%s", err, output)
	}
	if !response.OK || response.ID != request.ID || response.Rejected == nil || !*response.Rejected || response.Error != nil {
		t.Fatalf("expected clean rejection, got %+v", response)
	}
}

func TestBuildAOTBundleSpecActionDomains(t *testing.T) {
	actor := GroundValue{Kind: "identity", EntityType: "User", ID: "alice"}
	doc := GroundValue{Kind: "identity", EntityType: "Document", ID: "d1"}
	baseRequests := []BundleRequest{
		{
			ID:              "req_0",
			RuntimeBindings: map[string]GroundValue{},
			ContextFacts:    []GroundFact{},
			Operations: []BundleOperation{
				{ID: "auth_read", Kind: "authorize", Actor: &actor, Action: "read", Resource: &doc},
				{ID: "auth_write", Kind: "authorize", Actor: &actor, Action: "write", Resource: &doc},
				{ID: "enum_write", Kind: "enumerate", Actor: &actor, Action: "write", ResourceType: "Document"},
				{ID: "filt_write", Kind: "filter", Actor: &actor, Action: "write", Candidates: []GroundValue{doc}},
			},
		},
	}

	wantReadAllowed := []RequestResult{
		{
			ID: "req_0",
			Operations: []OperationOutput{
				{ID: "auth_read", Result: boolResult(true)},
				{ID: "auth_write", Result: boolResult(false)},
				{ID: "enum_write", Result: valuesResult([]GroundValue{})},
				{ID: "filt_write", Result: valuesResult([]GroundValue{})},
			},
		},
	}
	wantAllDenied := []RequestResult{
		{
			ID: "req_0",
			Operations: []OperationOutput{
				{ID: "auth_read", Result: boolResult(false)},
				{ID: "auth_write", Result: boolResult(false)},
				{ID: "enum_write", Result: valuesResult([]GroundValue{})},
				{ID: "filt_write", Result: valuesResult([]GroundValue{})},
			},
		},
	}

	t.Run("closed variable equality excludes unreferenced requested actions", func(t *testing.T) {
		bundle := SemanticBundle{
			Version:      1,
			Seed:         "aot-closed-var-eq",
			Level:        "deductive",
			Capabilities: []string{"core-deductive"},
			Declarations: Declarations{
				Entities: []string{"User", "Document"},
				Globals:  []GlobalDecl{},
				Predicates: []PredicateDecl{
					{Name: "direct", ArgTypes: []string{"User", "Document"}, Kind: "fact"},
				},
			},
			Rules: Rules{
				Helpers: []RuleAst{},
				Denies:  []RuleAst{},
				Allows: []RuleAst{
					{
						ID: "ra_0",
						Head: RuleHead{
							Predicate: "allow",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "var", Name: "act", TypeName: "string"},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
						Body: &ConditionAst{
							Kind: "and",
							Items: []ConditionAst{
								{Kind: "atom", Predicate: "direct", Terms: []RuleTerm{
									{Kind: "var", Name: "u", TypeName: "User"},
									{Kind: "var", Name: "d", TypeName: "Document"},
								}},
								{
									Kind:  "cmp",
									Op:    "eq",
									Left:  &RuleTerm{Kind: "var", Name: "act", TypeName: "string"},
									Right: &RuleTerm{Kind: "const", Value: &GroundValue{Kind: "string", Value: "read"}},
								},
							},
						},
					},
				},
			},
			GroundFacts: []GroundFact{
				{Predicate: "direct", Terms: []GroundValue{actor, doc}},
			},
			Requests: baseRequests,
		}

		spec := buildAOTBundleSpec(bundle)
		res, ok := spec.Resources["Document"]
		if !ok {
			t.Fatalf("expected Document resource in spec, got %#v", spec.Resources)
		}
		if !reflect.DeepEqual(res.Actions, []string{"read"}) {
			t.Fatalf("expected closed actions [read], got %#v", res.Actions)
		}

		aotRuns, err := EvaluateAOTBatch(context.Background(), testPostgresURL(), []WorkerRequest{{ID: "closed", Bundle: bundle}}, []string{"specialized"})
		if err != nil {
			t.Fatalf("EvaluateAOTBatch(closed) failed: %v", err)
		}
		if len(aotRuns) != 1 || len(aotRuns[0].Responses) != 1 || !aotRuns[0].Responses[0].OK {
			t.Fatalf("unexpected AOT closed response: %#v", aotRuns)
		}
		if diff := diffRequestResults("aot-closed", aotRuns[0].Responses[0].Requests, "expected", wantReadAllowed); diff != "" {
			t.Fatalf("aot-closed mismatch: %s", diff)
		}
	})

	t.Run("helper-mediated closed equality restricts actions", func(t *testing.T) {
		bundle := SemanticBundle{
			Version:      1,
			Seed:         "aot-helper-closed",
			Level:        "deductive",
			Capabilities: []string{"core-deductive"},
			Declarations: Declarations{
				Entities: []string{"User", "Document"},
				Globals:  []GlobalDecl{},
				Predicates: []PredicateDecl{
					{Name: "direct", ArgTypes: []string{"User", "Document"}, Kind: "fact"},
					{Name: "can_act", ArgTypes: []string{"User", "string", "Document"}, Kind: "derived"},
				},
			},
			Rules: Rules{
				Denies: []RuleAst{},
				Helpers: []RuleAst{
					{
						ID: "rh_0",
						Head: RuleHead{
							Predicate: "can_act",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "var", Name: "a", TypeName: "string"},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
						Body: &ConditionAst{
							Kind: "and",
							Items: []ConditionAst{
								{Kind: "atom", Predicate: "direct", Terms: []RuleTerm{
									{Kind: "var", Name: "u", TypeName: "User"},
									{Kind: "var", Name: "d", TypeName: "Document"},
								}},
								{
									Kind:  "cmp",
									Op:    "eq",
									Left:  &RuleTerm{Kind: "const", Value: &GroundValue{Kind: "string", Value: "read"}},
									Right: &RuleTerm{Kind: "var", Name: "a", TypeName: "string"},
								},
							},
						},
					},
				},
				Allows: []RuleAst{
					{
						ID: "ra_0",
						Head: RuleHead{
							Predicate: "allow",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "var", Name: "act", TypeName: "string"},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
						Body: &ConditionAst{
							Kind:      "atom",
							Predicate: "can_act",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "var", Name: "act", TypeName: "string"},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
					},
				},
			},
			GroundFacts: []GroundFact{
				{Predicate: "direct", Terms: []GroundValue{actor, doc}},
			},
			Requests: baseRequests,
		}

		spec := buildAOTBundleSpec(bundle)
		res, ok := spec.Resources["Document"]
		if !ok {
			t.Fatalf("expected Document resource in spec, got %#v", spec.Resources)
		}
		if !reflect.DeepEqual(res.Actions, []string{"read"}) {
			t.Fatalf("expected helper-closed actions [read], got %#v", res.Actions)
		}

		aotRuns, err := EvaluateAOTBatch(context.Background(), testPostgresURL(), []WorkerRequest{{ID: "helper", Bundle: bundle}}, []string{"specialized"})
		if err != nil {
			t.Fatalf("EvaluateAOTBatch(helper) failed: %v", err)
		}
		if len(aotRuns) != 1 || len(aotRuns[0].Responses) != 1 || !aotRuns[0].Responses[0].OK {
			t.Fatalf("unexpected AOT helper response: %#v", aotRuns)
		}
		if diff := diffRequestResults("aot-helper", aotRuns[0].Responses[0].Requests, "expected", wantReadAllowed); diff != "" {
			t.Fatalf("aot-helper mismatch: %s", diff)
		}
	})

	t.Run("open table string action column includes requested actions", func(t *testing.T) {
		bundle := SemanticBundle{
			Version:      1,
			Seed:         "aot-open-table-action",
			Level:        "deductive",
			Capabilities: []string{"core-deductive"},
			Declarations: Declarations{
				Entities: []string{"User", "Document"},
				Globals:  []GlobalDecl{},
				Predicates: []PredicateDecl{
					{Name: "grant", ArgTypes: []string{"User", "string", "Document"}, Kind: "fact"},
				},
			},
			Rules: Rules{
				Helpers: []RuleAst{},
				Denies:  []RuleAst{},
				Allows: []RuleAst{
					{
						ID: "ra_0",
						Head: RuleHead{
							Predicate: "allow",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "var", Name: "act", TypeName: "string"},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
						Body: &ConditionAst{
							Kind:      "atom",
							Predicate: "grant",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "var", Name: "act", TypeName: "string"},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
					},
				},
			},
			GroundFacts: []GroundFact{
				{Predicate: "grant", Terms: []GroundValue{actor, {Kind: "string", Value: "read"}, doc}},
			},
			Requests: baseRequests,
		}

		spec := buildAOTBundleSpec(bundle)
		res, ok := spec.Resources["Document"]
		if !ok {
			t.Fatalf("expected Document resource in spec, got %#v", spec.Resources)
		}
		if !reflect.DeepEqual(res.Actions, []string{"read", "write"}) {
			t.Fatalf("expected open actions [read write], got %#v", res.Actions)
		}

		aotRuns, err := EvaluateAOTBatch(context.Background(), testPostgresURL(), []WorkerRequest{{ID: "open", Bundle: bundle}}, []string{"specialized"})
		if err != nil {
			t.Fatalf("EvaluateAOTBatch(open) failed: %v", err)
		}
		if len(aotRuns) != 1 || len(aotRuns[0].Responses) != 1 || !aotRuns[0].Responses[0].OK {
			t.Fatalf("unexpected AOT open response: %#v", aotRuns)
		}
		if diff := diffRequestResults("aot-open", aotRuns[0].Responses[0].Requests, "expected", wantReadAllowed); diff != "" {
			t.Fatalf("aot-open mismatch: %s", diff)
		}
	})

	t.Run("contradictory closed actions short-circuit via evaluateEmptyAOTBundle", func(t *testing.T) {
		bundle := SemanticBundle{
			Version:      1,
			Seed:         "aot-contradictory-actions",
			Level:        "deductive",
			Capabilities: []string{"core-deductive"},
			Declarations: Declarations{
				Entities: []string{"User", "Document"},
				Globals:  []GlobalDecl{},
				Predicates: []PredicateDecl{
					{Name: "direct", ArgTypes: []string{"User", "Document"}, Kind: "fact"},
				},
			},
			Rules: Rules{
				Helpers: []RuleAst{},
				Denies:  []RuleAst{},
				Allows: []RuleAst{
					{
						ID: "ra_0",
						Head: RuleHead{
							Predicate: "allow",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "var", Name: "act", TypeName: "string"},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
						Body: &ConditionAst{
							Kind: "and",
							Items: []ConditionAst{
								{Kind: "atom", Predicate: "direct", Terms: []RuleTerm{
									{Kind: "var", Name: "u", TypeName: "User"},
									{Kind: "var", Name: "d", TypeName: "Document"},
								}},
								{
									Kind:  "cmp",
									Op:    "eq",
									Left:  &RuleTerm{Kind: "var", Name: "act", TypeName: "string"},
									Right: &RuleTerm{Kind: "const", Value: &GroundValue{Kind: "string", Value: "read"}},
								},
								{
									Kind:  "cmp",
									Op:    "eq",
									Left:  &RuleTerm{Kind: "var", Name: "act", TypeName: "string"},
									Right: &RuleTerm{Kind: "const", Value: &GroundValue{Kind: "string", Value: "write"}},
								},
							},
						},
					},
				},
			},
			GroundFacts: []GroundFact{
				{Predicate: "direct", Terms: []GroundValue{actor, doc}},
			},
			Requests: baseRequests,
		}

		spec := buildAOTBundleSpec(bundle)
		if len(spec.Resources) != 0 {
			t.Fatalf("expected empty Resources for contradictory actions, got %#v", spec.Resources)
		}

		emptyResp, wErr := evaluateEmptyAOTBundle(WorkerRequest{ID: "empty", Bundle: bundle})
		if wErr != nil || !emptyResp.OK {
			t.Fatalf("evaluateEmptyAOTBundle failed: resp=%#v err=%#v", emptyResp, wErr)
		}
		if diff := diffRequestResults("empty-helper", emptyResp.Requests, "expected", wantAllDenied); diff != "" {
			t.Fatalf("evaluateEmptyAOTBundle mismatch: %s", diff)
		}

		aotRuns, err := EvaluateAOTBatch(context.Background(), testPostgresURL(), []WorkerRequest{{ID: "empty", Bundle: bundle}}, []string{"specialized", "shared"})
		if err != nil {
			t.Fatalf("EvaluateAOTBatch(empty) failed: %v", err)
		}
		if len(aotRuns) != 2 {
			t.Fatalf("expected 2 modes, got %d", len(aotRuns))
		}
		for _, run := range aotRuns {
			if len(run.Responses) != 1 || !run.Responses[0].OK {
				t.Fatalf("AOT mode %s failed on contradictory bundle: %#v", run.Mode, run.Responses)
			}
			if diff := diffRequestResults("aot-"+run.Mode, run.Responses[0].Requests, "expected", wantAllDenied); diff != "" {
				t.Fatalf("AOT %s mismatch on contradictory bundle: %s", run.Mode, diff)
			}
		}
	})
}
