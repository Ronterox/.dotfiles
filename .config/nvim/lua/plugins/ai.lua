return {
	-- Local FIM autocomplete, served by llama-server on 127.0.0.1:8012.
	-- Plugin and server load on the first InsertEnter. The server is shared by
	-- every nvim using it and stopped when the last of them exits. After 2 min
	-- idle it sleeps (frees VRAM and RAM, keeps the process); the next request
	-- wakes it in ~3s, like a cold start. Log: stdpath('log')/llama-server.log
	{
		'ggml-org/llama.vim',
		enabled = false,
		-- TermEnter: terminal mode has its own client (rontero/llama_term.lua)
		-- but needs the server started here.
		event = { 'InsertEnter', 'TermEnter' },
		init = function()
			vim.g.llama_config = {
				show_info = 0,
				-- Tab / S-Tab / C-L / C-H are buffer-local and exist only while a
				-- suggestion is shown, so plain Tab keeps working otherwise.
				keymap_fim_trigger = '<M-l>',
				keymap_fim_accept_word = '<C-j>',
				-- Defaults use <leader>l… (Space lag in insert, clashes with harpoon
				-- <leader>l) and grab normal-mode <Tab>/<Esc> for the instruct
				-- feature, which needs a chat model anyway.
				keymap_debug_toggle = '',
				keymap_inst_trigger = '',
				keymap_inst_rerun = '',
				keymap_inst_continue = '',
				keymap_inst_accept = '',
				keymap_inst_cancel = '',
			}
		end,
		config = function()
			-- llama.vim maps the trigger on InsertEnter, which already fired for the
			-- insert that loaded it; map it for this buffer too.
			vim.cmd('inoremap <buffer> <expr> <silent> <M-l> llama#fim_inline(v:false, v:false)')
			require('rontero.llama_term').setup()

			if vim.fn.executable('llama-server') == 0 then return end

			-- Each nvim using the server leaves a file in clients/; the last one to
			-- exit stops the server, but only one we started (recorded in pidfile).
			local dir = vim.fn.stdpath('state') .. '/llama-fim'
			local clients, pidfile = dir .. '/clients', dir .. '/server.pid'
			vim.fn.mkdir(clients, 'p')
			local me = clients .. '/' .. vim.fn.getpid()
			vim.fn.writefile({}, me)

			local function read(path)
				local f = io.open(path)
				if not f then return '' end
				local s = f:read('*a'); f:close()
				return s
			end

			vim.api.nvim_create_autocmd('VimLeavePre', {
				callback = function()
					os.remove(me)
					for name in vim.fs.dir(clients) do
						if vim.trim(read('/proc/' .. name .. '/comm')) == 'nvim' then return end
						os.remove(clients .. '/' .. name) -- crashed nvim
					end
					local pid = tonumber(read(pidfile))
					if pid and read('/proc/' .. pid .. '/cmdline'):find('fim-qwen', 1, true) then
						vim.uv.kill(pid, 'sigterm')
					end
					os.remove(pidfile)
				end,
			})

			local tcp = vim.uv.new_tcp()
			if not tcp then return end
			tcp:connect('127.0.0.1', 8012, function(err)
				tcp:close()
				if not err then return end -- already running
				vim.schedule(function()
					local log = vim.fn.stdpath('log') .. '/llama-server.log'
					-- Detached so it survives this nvim while others still use it.
					-- The preset serves 4 slots x 32k ctx with an 8 GB RAM prompt
					-- cache; llama.vim sends one request of ~1k tokens + ~10k extra
					-- context, so 1 slot / 16k / no RAM cache saves ~830 MB VRAM.
					local cmd = 'exec llama-server --fim-qwen-1.5b-default --sleep-idle-seconds 120'
						.. ' -np 1 -c 16384 -ub 512 --cache-ram 0 >>"$0" 2>&1'
					local proc = vim.system({ 'sh', '-c', cmd, log }, { detach = true })
					vim.fn.writefile({ tostring(proc.pid) }, pidfile)
				end)
			end)
		end,
	},
	{
		"ai-lsp",
		virtual = true, -- not real repo
		config = function()
			vim.diagnostic.config({
				virtual_text = {
					prefix = '●', -- Or '■', '▎', 'x'
					spacing = 4,
				},
				underline = true, -- This ensures the code itself is underlined
				severity_sort = true,
				signs = true,
			})

			-- For the text at the end of the line
			vim.api.nvim_set_hl(0, "DiagnosticVirtualTextError", { fg = "#ff0000", italic = true })
			vim.api.nvim_set_hl(0, "DiagnosticVirtualTextWarn", { fg = "#ffa500", italic = true })

			-- For the underline under the actual code
			vim.api.nvim_set_hl(0, "DiagnosticUnderlineError", { undercurl = true, sp = "#ff0000" })

			-- To make the whole line have a faint red background (Optional)
			vim.api.nvim_set_hl(0, "DiagnosticLineError", { bg = "#330000" })
		end
	},
}
