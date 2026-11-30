package platform

import "testing"

func TestDeclaredApp(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want App
		bad  bool
	}{
		{"true", "name: demo\nnotifs: true\n", App{Name: "demo", Notifs: true}, false},
		{"false", "name: demo\nnotifs: false\n", App{Name: "demo"}, false},
		{"missing", "name: demo\n", App{Name: "demo"}, false},
		{"notifs_id is read, not the name", "name: foo-bar\nnotifs: true\nnotifs_id: abc1234567\n", App{Name: "foo-bar", Notifs: true, NotifsID: "abc1234567"}, false},
		{"notifs_id absent stays empty", "name: foo-bar\nnotifs: true\n", App{Name: "foo-bar", Notifs: true}, false},
		{"empty", "", App{}, false},
		{"garbage", "name: [", App{}, true},
		{"wrong type", "name: demo\nnotifs: [a]\n", App{}, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := DeclaredApp([]byte(c.in))
			if (err != nil) != c.bad {
				t.Fatalf("err = %v, want error %v", err, c.bad)
			}
			if got != c.want {
				t.Fatalf("got %+v, want %+v", got, c.want)
			}
		})
	}
}
