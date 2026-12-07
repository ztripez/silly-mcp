self.onmessage = ({ data: { source, flags, sample, replacement, trims } }) => {
    try {
        const regex = new RegExp(source, flags);
        const template = replacement.replace(/{{match}}/gi, '$0');
        const result = sample.replace(regex, (...args) => {
            const named = typeof args.at(-1) === 'object';
            const groups = named ? args.at(-1) : {};
            const captures = args.slice(0, named ? -3 : -2);
            return template.replace(/\$(\d+)|\$<([^>]+)>/g, (_, number, name) => {
                return trims.reduce((value, trim) => value.replaceAll(trim, ''), String(
                    (number ? captures[Number(number)] : Object.hasOwn(groups, name) ? groups[name] : '') ?? '',
                ));
            });
        });
        if (result.length > 40000) throw new Error('The Regex output exceeds 40,000 characters.');
        self.postMessage({ result });
    } catch (error) {
        self.postMessage({ error: error.message });
    }
};
