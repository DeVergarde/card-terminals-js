// SPDX-License-Identifier: ISC

export default {
	test: {
		coverage: {
			provider: "v8",
			reporter: [["text", { skipFull: false }], "json"],
			include: ["{opi,ccv-twostep,jsonpos}/**/*.js"],
			exclude: ["**/tests/**", "**/cli.js"],
			thresholds: {
				perFile: true,
				lines: 100,
				branches: 100,
				functions: 100,
				statements: 100,
			},
		},
	},
};
