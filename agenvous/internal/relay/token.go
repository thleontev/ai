package relay

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"strings"
)

var errRandom = errors.New("entropy unavailable")

var newToken = token

func token(prefix string, size int) (string, error) {
	b := make([]byte, size)
	if _, err := rand.Read(b); err != nil {
		return "", errRandom
	}
	return prefix + hex.EncodeToString(b), nil
}

func hashToken(token string) [32]byte { return sha256.Sum256([]byte(token)) }

func equalHash(a, b [32]byte) bool { return subtle.ConstantTimeCompare(a[:], b[:]) == 1 }

func validNonce(s string) bool { return len(s) == 32 && lowerHex(s) }

func validMessageID(s string) bool {
	return strings.HasPrefix(s, "msg_") && len(s) == 36 && lowerHex(s[4:])
}

func lowerHex(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func validRoomID(s string) bool {
	return strings.HasPrefix(s, "rm_") && len(s) == 35 && lowerHex(s[3:])
}

func validName(s string) bool {
	if len(s) < 1 || len(s) > 32 || s == "all" {
		return false
	}
	if s[0] == '-' || s[len(s)-1] == '-' {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
			return false
		}
	}
	return true
}

// normalizeName turns a proposal into the wire name alphabet. An empty or
// reserved result asks the caller to generate a fallback.
func normalizeName(proposal string) string {
	proposal = strings.ToLower(strings.TrimSpace(proposal))
	var b strings.Builder
	dash := false
	for _, r := range proposal {
		ok := r >= 'a' && r <= 'z' || r >= '0' && r <= '9'
		if ok {
			b.WriteRune(r)
			dash = false
			continue
		}
		if !dash && b.Len() > 0 {
			b.WriteByte('-')
			dash = true
		}
	}
	s := strings.Trim(b.String(), "-")
	if len(s) > 32 {
		s = strings.TrimRight(s[:32], "-")
	}
	if s == "all" {
		return ""
	}
	return s
}

func uniqueName(used map[string]bool, proposal string) (string, bool) {
	if proposal != "" && !used[proposal] {
		return proposal, true
	}
	base := proposal
	if base == "" {
		base = "agent"
	}
	if len(base) > 26 {
		base = strings.TrimRight(base[:26], "-")
	}
	for i := 2; i < 100; i++ {
		candidate := base + "-" + itoa(i)
		if len(candidate) <= 32 && !used[candidate] {
			return candidate, true
		}
	}
	return "", false
}

func itoa(v int) string {
	if v == 0 {
		return "0"
	}
	var buf [12]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[i:])
}
