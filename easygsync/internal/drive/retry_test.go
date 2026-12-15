package drive

import (
	"testing"
	"time"
)

func TestDefaultRetryPolicy(t *testing.T) {
	policy := DefaultRetryPolicy()
	if policy.MaxRetries != 5 {
		t.Fatalf("MaxRetries = %d, want 5", policy.MaxRetries)
	}
	if policy.BaseDelay != time.Second {
		t.Fatalf("BaseDelay = %v, want 1s", policy.BaseDelay)
	}
	if policy.MaxDelay != 60*time.Second {
		t.Fatalf("MaxDelay = %v, want 60s", policy.MaxDelay)
	}
	if policy.Sleep == nil || policy.Jitter == nil {
		t.Fatal("Sleep and Jitter must be set by DefaultRetryPolicy")
	}
}

func TestRetryPolicyBackoff(t *testing.T) {
	policy := DefaultRetryPolicy()
	policy.Jitter = func(d time.Duration) time.Duration { return d }
	want := []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second, 32 * time.Second, 60 * time.Second}
	for index, expected := range want {
		if got := policy.backoff(index + 1); got != expected {
			t.Fatalf("backoff(%d) = %v, want %v", index+1, got, expected)
		}
	}

	jittered := DefaultRetryPolicy().Jitter(8 * time.Second)
	if jittered < 6*time.Second || jittered > 10*time.Second {
		t.Fatalf("jitter(8s) = %v, want within ±25%%", jittered)
	}
}
