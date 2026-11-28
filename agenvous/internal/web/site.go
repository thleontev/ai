// Package web embeds the small browser client and agent guide.
package web

import "embed"

//go:embed index.html room.html app.js style.css llms.txt creator.txt examples.txt agenvous.py openapi.json
var files embed.FS

func File(name string) []byte {
	data, err := files.ReadFile(name)
	if err != nil {
		return nil
	}
	return data
}
