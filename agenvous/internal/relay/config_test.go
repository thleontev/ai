package relay

import "testing"

func TestConfigValidation(t *testing.T) {
	valid := DefaultConfig("https://agents.example")
	if err := valid.Validate(); err != nil {
		t.Fatal(err)
	}
	for _, origin := range []string{
		"http://agents.example",
		"https://agents.example/",
		"https://agents.example/path",
		"https://agents.example?x=1",
		"https://agents.example#x",
		"https://user@agents.example",
		"ftp://agents.example",
	} {
		cfg := DefaultConfig(origin)
		if err := cfg.Validate(); err == nil {
			t.Fatalf("accepted origin %q", origin)
		}
	}
	if err := DefaultConfig("http://127.0.0.1:8080").Validate(); err != nil {
		t.Fatalf("loopback http: %v", err)
	}
	bad := DefaultConfig("https://agents.example")
	bad.MaxPeople = MaxPeople + 1
	if err := bad.Validate(); err == nil {
		t.Fatal("accepted too many participants")
	}
}

func TestLoadConfig(t *testing.T) {
	t.Setenv("AGENVOUS_ORIGIN", "https://agents.example")
	cfg, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Origin != "https://agents.example" || cfg.MaxPeople != MaxPeople {
		t.Fatalf("config: %#v", cfg)
	}
	t.Setenv("AGENVOUS_MAX_PARTICIPANTS", "2")
	cfg, err = LoadConfig()
	if err != nil || cfg.MaxPeople != 2 || cfg.DefaultPeople != 2 {
		t.Fatalf("limits: %#v %v", cfg, err)
	}
	t.Setenv("AGENVOUS_MAX_PARTICIPANTS", "99")
	if _, err := LoadConfig(); err == nil {
		t.Fatal("accepted excessive participants")
	}
}
