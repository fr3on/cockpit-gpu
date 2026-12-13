.PHONY: test check install uninstall

test: check
	python3 -m unittest discover -s tests
	node tests/render_check.js
	TZ=Pacific/Kiritimati node tests/render_check.js

check:
	python3 -m py_compile gpu/gpu-collect.py
	node --check gpu/gpu.js
	sh -n install.sh
	sh -n uninstall.sh

install:
	sh install.sh

uninstall:
	sh uninstall.sh
